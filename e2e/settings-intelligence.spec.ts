import { expect, test, type Page } from '@playwright/test';
import { mkdir } from 'node:fs/promises';
import { buildFabricStatusSnapshot } from '../lib/ai-providers/fabric/status';
import { FABRIC_VENUES } from '../lib/ai-providers/fabric/contract';
import { bootstrapUnlockedSession, openUnlockedDocument, assertNoHorizontalOverflow } from './utils';
import { installFunctionsMocks } from './fixtures/settings-functions';

type Scenario = Readonly<{
    chatgpt: 'disconnected' | 'connected';
    network: 'local-only' | 'network-home-base' | 'failed';
    mandates: 'none' | 'sending' | 'renewed' | 'failed' | 'registrations-failed';
    providers: 'off' | 'failed';
}>;

const ALL_LOCAL: Scenario = { chatgpt: 'disconnected', network: 'local-only', mandates: 'none', providers: 'off' };
const PROVIDERS_OFF = { schemaVersion: 'mediflow.provider-egress-status.v2', revision: `sha256_${'0'.repeat(64)}`, origin: 'default', pending: null,
    controllerDeclaration: null, functions: [{ functionId: 'dossier_step_entries', documents: 'synthetic_only', providers: (['openai', 'anthropic'] as const)
        .map(provider => ({ provider, enabled: false, model: null, patientDocuments: false, credentialConfigured: false })) }] };
const status = buildFabricStatusSnapshot({ ollama: () => ({ status: 'denied', reason: 'missing' }) });
const observability = { schemaVersion: 'mediflow.ai.fabric-observability.v1', fallback: 'denied_by_contract',
    observations: FABRIC_VENUES.map(venue => ({ venue, state: 'unknown', reason: 'not_probed' })) };
const screenshots = process.env.INTELLIGENCE_SCREENSHOTS;

function requireSynthetic(baseURL: string | undefined): asserts baseURL is string {
    if (!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw Error('Isolated synthetic loopback required');
}

async function installReadings(page: Page, scenario: { current: Scenario }) {
    await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const now = Date.now();
        const value = scenario.current;
        if (route.request().method() !== 'GET') return route.fallback();
        if (path === '/api/ai/fabric/status') return route.fulfill({ json: status });
        if (path === '/api/ai/fabric/observability') return route.fulfill({ json: observability });
        if (path === '/api/settings/ai/chatgpt/status') return route.fulfill({ json: {
            state: value.chatgpt, notice: null, plan: null, loginExpiresAt: null, actions: [value.chatgpt === 'connected' ? 'logout' : 'connect'],
            inferenceEnabled: false, executionBlock: 'data_boundary_unqualified' } });
        if (path === '/api/settings/ai/provider-egress') return value.providers === 'failed'
            ? route.fulfill({ status: 503, json: { error: 'Synthetic unavailable' } })
            : route.fulfill({ json: PROVIDERS_OFF });
        if (path === '/api/local-voice/model') return route.fulfill({ json: { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' } });
        if (path === '/api/system/network-overview') return value.network === 'failed'
            ? route.fulfill({ status: 503, json: { error: 'Synthetic unavailable' } })
            : route.fulfill({ json: { session: { operatingMode: value.network } } });
        if (path === '/api/agent-mandates') return value.mandates === 'failed'
            ? route.fulfill({ status: 503, json: { error: 'Synthetic unavailable' } })
            : route.fulfill({ json: value.mandates !== 'sending' ? [] : [{ id: '00000000-0000-4000-8000-000000000001', provider: 'openai',
                operations: ['open_visit'], allowsClinicalEgress: true, actorRef: 'synthetic', archiveGeneration: 'synthetic',
                createdAt: now - 60_000, expiresAt: now + 4 * 3_600_000, revokedAt: null }] });
        if (path === '/api/agent-mandates/registrations') return value.mandates === 'registrations-failed'
            ? route.fulfill({ status: 503, json: { code: 'AGENT_REGISTRATION_UNAVAILABLE' } })
            : route.fulfill({ json: value.mandates !== 'renewed' ? [] : [{ id: '00000000-0000-4000-8000-000000000002', name: 'Assistente sintetico',
                lastRenewalAt: now - 60_000, revokedAt: null,
                currentMandate: { provider: 'openai', allowsClinicalEgress: true, expiresAt: now + 4 * 3_600_000, revokedAt: null } }] });
        return route.fallback();
    });
}

async function capture(page: Page, name: string) {
    if (!screenshots) return;
    await mkdir(screenshots, { recursive: true });
    for (const theme of ['chiaro', 'scuro'] as const) for (const width of [1440, 390]) {
        await page.setViewportSize({ width, height: width === 390 ? 4200 : 2600 });
        await page.evaluate(dark => {
            document.documentElement.classList.toggle('dark', dark);
            document.documentElement.classList.toggle('light', !dark);
            document.documentElement.dataset.theme = dark ? 'grafite' : 'giorno';
        }, theme === 'scuro');
        await assertNoHorizontalOverflow(page, [{ label: 'intelligenza', selector: '[data-testid="settings-intelligence-section"]' }]);
        await page.screenshot({ path: `${screenshots}/${name}-${theme}-${width}.png`, fullPage: true, animations: 'disabled' });
    }
    await page.setViewportSize({ width: 1440, height: 1000 });
}

test('Intelligenza: tutto locale, anteprima, conferma e rilettura di un interruttore', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    const scenario = { current: ALL_LOCAL };
    await installReadings(page, scenario);
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const surface = page.getByTestId('settings-intelligence-section');
        await expect(page.getByRole('heading', { level: 1, name: 'Intelligenza e riservatezza', exact: true })).toBeVisible();
        await expect(surface.getByRole('heading', { level: 2, name: 'Esce qualche dato dal Mac?', exact: true })).toBeVisible();
        await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto dalla configurazione alle');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('No. Nessun dato dei pazienti esce da questo Mac.');
        await expect(egress).toContainText('Backup ed esportazioni restano gesti espliciti');
        const who = page.getByTestId('intelligence-who-answer');
        await expect(who).toContainText('11 regole fisse');
        await expect(who).toContainText('0 servizi esterni in uso');

        const table = page.getByTestId('intelligence-who-table');
        await expect(table.getByRole('switch')).toHaveCount(3);
        const treatment = page.getByTestId('intelligence-row-treatment_reasoning');
        await expect(treatment).toContainText('Non disponibile in questa versione');
        await expect(treatment.getByRole('switch')).toHaveCount(0);
        await expect(page.getByTestId('intelligence-row-document_reading').getByRole('link', { name: 'Regola' })).toHaveAttribute('href', '/settings/ai/funzioni');
        await page.getByTestId('intelligence-fixed-rules').getByText('11 funzioni con regole fisse, sempre sul Mac', { exact: true }).click();
        await expect(page.getByTestId('intelligence-fixed-rules')).toContainText('Esportazione FHIR');
        for (const href of ['/settings/ai/modelli', '/settings/ai/chatgpt', '/settings/agenti', '/settings/ai/funzioni']) {
            await expect(surface.getByRole('region', { name: 'Dove si regola' }).locator(`a[href="${href}"]`)).toHaveCount(1);
        }
        await capture(page, 'tutto-locale');

        const insight = table.getByRole('switch', { name: 'Quadro paziente', exact: true });
        await expect(insight).toHaveAttribute('aria-checked', 'true');
        await insight.click();
        const bar = page.getByRole('region', { name: 'Modifiche da confermare' });
        await expect(bar).toContainText('1 modifica da confermare');
        await expect(page.getByTestId('intelligence-row-patient_insight')).toHaveAttribute('data-pending', 'true');
        await expect(page.getByTestId('intelligence-row-patient_insight')).toContainText('Da spegnere');
        expect(mock.preferenceWrites).toEqual([]);
        await expect(surface.locator('button.mf-button-primary:visible')).toHaveCount(1);
        await capture(page, 'modifica-in-attesa');
        await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
        await expect(bar).toHaveCount(0);
        await expect(insight).toHaveAttribute('aria-checked', 'true');
        expect(mock.preferenceWrites).toEqual([]);

        await insight.click();
        await bar.getByRole('button', { name: 'Applica', exact: true }).click();
        await expect(surface.getByRole('status').filter({ hasText: 'Impostazioni salvate e rilette' })).toBeVisible();
        expect(mock.preferenceWrites).toHaveLength(1);
        expect(mock.config.aiPatientInsightKillSwitch).toBe('disabled');
        await expect(insight).toHaveAttribute('aria-checked', 'false');
        await expect(page.getByTestId('intelligence-row-patient_insight')).toContainText('Spenta');

        await page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto dalla configurazione alle');
        await expect(insight).toHaveAttribute('aria-checked', 'false');
        expect(mock.preferenceWrites).toHaveLength(1);
        expect(mock.settingsWrites).toEqual([]);
        expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Intelligenza: con ChatGPT, mandato con invio e rete locale la risposta elenca le uscite', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    await installReadings(page, { current: { chatgpt: 'connected', network: 'network-home-base', mandates: 'sending', providers: 'off' } });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Sì, in 3 casi che hai autorizzato.');
        await expect(egress).toContainText('Sintesi dei documenti con ChatGPT');
        await expect(egress).toContainText('Un assistente collegato');
        await expect(egress).toContainText('iPhone e iPad in rete locale');
        await expect(egress).not.toContainText('Nessun dato dei pazienti esce');
        await expect(egress.getByRole('link', { name: 'Revoca' })).toHaveAttribute('href', '/settings/agenti');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('2 servizi esterni in uso');
        await expect(page.getByTestId('intelligence-row-document_synthesis')).toContainText('Solo se confermi l’invio');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('Sì, l’autorizzazione lo consente');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('1 autorizzazione attiva fino');
        await capture(page, 'uscite');
        expect(mock.preferenceWrites).toEqual([]); expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Intelligenza: una lettura fallita dice «Non letto» e mai «No» finché la rilettura non riesce', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    const scenario = { current: { ...ALL_LOCAL, network: 'failed', mandates: 'failed', providers: 'failed' } as Scenario };
    await installReadings(page, scenario);
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Non letto.');
        await expect(egress).toContainText('assistenti collegati, iPhone e iPad in rete locale, OpenAI e Anthropic');
        await expect(egress).not.toContainText('Nessun dato dei pazienti esce');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('Non letto');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('Servizi esterni in uso: non letto');
        await capture(page, 'lettura-fallita');
        scenario.current = ALL_LOCAL;
        await egress.getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(egress).toContainText('No. Nessun dato dei pazienti esce da questo Mac.');
        expect(mock.preferenceWrites).toEqual([]); expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Intelligenza: un assistente con il mandato rinnovato è un’uscita; senza l’elenco degli assistenti la risposta è «Non letto»', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    const scenario = { current: { ...ALL_LOCAL, mandates: 'renewed' } as Scenario };
    await installReadings(page, scenario);
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Sì, in un caso che hai autorizzato.');
        await expect(egress).toContainText('Un assistente collegato');
        await expect(egress).not.toContainText('Nessun dato dei pazienti esce');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('1 autorizzazione attiva fino');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('1 servizi esterni in uso');
        scenario.current = { ...ALL_LOCAL, mandates: 'registrations-failed' };
        await page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(egress).toContainText('Non letto.');
        await expect(egress).toContainText('assistenti collegati');
        await expect(egress).not.toContainText('Nessun dato dei pazienti esce');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('Non letto');
        expect(mock.preferenceWrites).toEqual([]); expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Intelligenza: mentre si applica, lo switch in attesa non si può più usare per annullare', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    await installReadings(page, { current: ALL_LOCAL });
    let releaseApply: () => void = () => {};
    const applyHeld = new Promise<void>(resolve => { releaseApply = resolve; });
    let applyStarted = false;
    await page.route('**/api/settings/ai/functions', async route => {
        if (route.request().method() === 'POST') { applyStarted = true; await applyHeld; }
        return route.fallback();
    });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const insight = page.getByTestId('intelligence-who-table').getByRole('switch', { name: 'Quadro paziente', exact: true });
        await insight.click();
        const bar = page.getByRole('region', { name: 'Modifiche da confermare' });
        await expect(bar).toContainText('1 modifica da confermare');
        await expect(insight).toBeEnabled();
        await bar.getByRole('button', { name: 'Applica', exact: true }).click();
        await expect.poll(() => applyStarted).toBe(true);
        await expect(insight).toBeDisabled();
        await expect(bar.getByRole('button', { name: 'Annulla', exact: true })).toBeDisabled();
        releaseApply();
        await expect(page.getByTestId('settings-intelligence-section').getByRole('status').filter({ hasText: 'Impostazioni salvate e rilette' })).toBeVisible();
        await expect(insight).toHaveAttribute('aria-checked', 'false');
        expect(mock.preferenceWrites).toHaveLength(1);
        expect(mock.blocked).toEqual([]);
    } finally { releaseApply(); await mock.close(); }
});

test('/settings/ai porta a Intelligenza e riservatezza', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    await openUnlockedDocument(page, '/settings/ai');
    await expect(page).toHaveURL(/\/settings\/intelligenza$/);
    await expect(page.getByTestId('settings-intelligence-section')).toBeVisible();
    await expect(page.locator('#dettagli-tecnici')).not.toHaveAttribute('open');
});

test('/settings/ai/fabric apre i dettagli tecnici della nuova pagina', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    await openUnlockedDocument(page, '/settings/ai/fabric');
    await expect(page).toHaveURL(/\/settings\/intelligenza#dettagli-tecnici$/);
    await expect(page.locator('#dettagli-tecnici')).toHaveAttribute('open', '');
    await expect(page.getByTestId('fabric-provider-section')).toBeVisible();
    await expect(page.getByTestId('fabric-capability-registry')).toBeVisible();
    await expect(page.getByTestId('function-status-panel')).toContainText('Configurazione letta il');
});

test('/settings/ai/funzioni rimanda in testa a Intelligenza e riservatezza', async ({ page }) => {
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    await openUnlockedDocument(page, '/settings/ai/funzioni');
    const link = page.getByTestId('functions-overview-link').getByRole('link', { name: 'Apri Intelligenza e riservatezza', exact: true });
    await expect(link).toHaveAttribute('href', '/settings/intelligenza');
    await expect(page.getByRole('heading', { name: 'Parametri avanzati', exact: true })).toBeVisible();
});
