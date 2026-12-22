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
}>;

const ALL_LOCAL: Scenario = { chatgpt: 'disconnected', network: 'local-only', mandates: 'none' };
const status = buildFabricStatusSnapshot({ ollama: () => ({ status: 'denied', reason: 'missing' }) });
const observability = { schemaVersion: 'mediflow.ai.fabric-observability.v1', fallback: 'denied_by_contract',
    observations: FABRIC_VENUES.map(venue => ({ venue, state: 'unknown', reason: 'not_probed' })) };
const screenshots = process.env.INTELLIGENCE_SCREENSHOTS;

function requireSynthetic(baseURL: string | undefined): asserts baseURL is string {
    if (!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000') throw Error('Isolated synthetic loopback required');
}

const ordinarySettings = (enabled: boolean) => ({
    schema: 'mediflow.chatgpt-ordinary-settings.v1', revision: 'sha256_' + 'a'.repeat(64), enabled,
    retention: 'chatgpt_service_terms_apply', lanes: { document_synthesis: 'enabled' },
    preferences: Object.fromEntries(['document_synthesis', 'smart_import', 'patient_insight', 'treatment_reasoning']
        .map(id => [id, { use: 'local', model: null, effort: null }])),
});

async function installReadings(page: Page, scenario: { current: Scenario }) {
    await page.route('**/api/**', async route => {
        const path = new URL(route.request().url()).pathname;
        const now = Date.now();
        const value = scenario.current;
        if (route.request().method() !== 'GET') return route.fallback();
        if (path === '/api/ai/fabric/status') return route.fulfill({ json: status });
        if (path === '/api/ai/fabric/observability') return route.fulfill({ json: observability });
        if (path === '/api/settings/ai/chatgpt/ordinary/settings') return route.fulfill({ json: ordinarySettings(value.chatgpt === 'connected') });
        if (path === '/api/local-voice/model') return route.fulfill({ json: { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' } });
        if (path === '/api/system/network-overview') return value.network === 'failed'
            ? route.fulfill({ status: 503, json: { error: 'Synthetic unavailable' } })
            : route.fulfill({ json: { session: { operatingMode: value.network } } });
        if (path === '/api/agent-mandates/registrations') {
            expect(new URL(route.request().url()).search).toBe('?view=permissions');
            if (value.mandates.endsWith('failed')) return route.fulfill({ status: 503, json: { code: 'AGENT_REGISTRATION_UNAVAILABLE' } });
            return route.fulfill({ json: value.mandates === 'none' ? [] : [{ operations: ['visita.apri'], provider: 'openai',
                allowsClinicalEgress: true, expiresAt: now + 4 * 3_600_000, revokedAt: null }] });
        }
        return route.fallback();
    });
}

async function rereadSettings(page: Page) {
    await Promise.all([
        page.waitForResponse(response => new URL(response.url()).pathname === '/api/ai/fabric/status'),
        page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click(),
    ]);
    await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto alle');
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
        await expect(surface.getByRole('heading', { level: 2, name: 'Quando possono uscire dati dal Mac?', exact: true })).toBeVisible();
        await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto alle');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Nessun invio abilitato dalle impostazioni lette.');
        await expect(egress).toContainText('Qui vedi i permessi attuali');
        const who = page.getByTestId('intelligence-who-answer');
        await expect(who).toContainText('11 regole fisse');
        await expect(who).toContainText('0 canali esterni autorizzati');

        const shortcuts = surface.getByRole('navigation', { name: 'Configura i canali' });
        const links = shortcuts.getByRole('link');
        await expect(links).toHaveCount(4);
        const firstLink = await links.nth(0).boundingBox();
        const secondLink = await links.nth(1).boundingBox();
        expect(firstLink!.height).toBeGreaterThanOrEqual(44);
        expect(firstLink!.y).toBe(secondLink!.y);
        await expect(links.nth(0)).toHaveAttribute('href', '#dettatura');
        await expect(links.nth(1)).toHaveAttribute('href', '/settings/agenti#mandato-nuovo');
        const table = page.getByTestId('intelligence-who-table');
        await expect(table.getByRole('switch')).toHaveCount(3);
        const treatment = page.getByTestId('intelligence-row-treatment_reasoning');
        await expect(treatment).toContainText('Non disponibile in questa versione');
        await expect(treatment.getByRole('switch')).toHaveCount(0);
        await expect(page.getByTestId('intelligence-row-document_reading').getByRole('link', { name: 'Regola' })).toHaveAttribute('href', '/settings/ai/funzioni');
        await page.getByTestId('intelligence-fixed-rules').getByText('11 funzioni con regole fisse, sempre sul Mac', { exact: true }).click();
        await expect(page.getByTestId('intelligence-fixed-rules')).toContainText('Esportazione FHIR');
        for (const href of ['/settings/ai/modelli', '/settings/ai/chatgpt', '/settings/agenti#mandato-nuovo', '/settings/agenti#codex-ambulatorio', '/settings/ai/funzioni', '/settings/ai/provider-esterni']) {
            await expect(surface.getByRole('region', { name: 'Dove lavorare' }).locator(`a[href="${href}"]`)).toHaveCount(1);
        }
        const voice = page.getByRole('region', { name: 'Dettatura', exact: true });
        await expect(voice).toContainText('Per installare il modello');
        await expect(voice).toContainText('Trascrivi un file');
        await expect(voice.getByRole('link', { name: 'Registra o trascrivi una prima visita' })).toHaveAttribute('href', '/patients/new#registrazione');
        await expect(voice.getByRole('link', { name: 'Cerca un paziente' })).toHaveAttribute('href', '/?area=incarico#ricerca-pazienti');
        await expect(voice.getByRole('button')).toHaveCount(0);
        await page.route('**/api/local-voice/model', route => route.fulfill({ json: { phase: 'done', received: 100, total: 100, reason: null } }));
        await page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(voice).toContainText('Modello della voce installato.');
        await expect(voice).not.toContainText('Per installare il modello');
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
        await rereadSettings(page);
        await expect(bar).toContainText('1 modifica da confermare');
        await expect(page.getByTestId('intelligence-row-patient_insight')).toContainText('Da spegnere');
        expect(mock.preferenceWrites).toEqual([]);
        await bar.getByRole('button', { name: 'Annulla', exact: true }).click();
        await expect(bar).toHaveCount(0);
        await expect(insight).toHaveAttribute('aria-checked', 'true');
        expect(mock.preferenceWrites).toEqual([]);

        await insight.click();
        await bar.getByRole('button', { name: 'Applica', exact: true }).click();
        await expect(surface.getByRole('status').filter({ hasText: 'Impostazioni salvate.' })).toBeVisible();
        expect(mock.preferenceWrites).toHaveLength(1);
        expect(mock.config.aiPatientInsightKillSwitch).toBe('disabled');
        await expect(insight).toHaveAttribute('aria-checked', 'false');
        await expect(page.getByTestId('intelligence-row-patient_insight')).toContainText('Spenta');

        await page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto alle');
        await expect(insight).toHaveAttribute('aria-checked', 'false');
        expect(mock.preferenceWrites).toHaveLength(1);
        expect(mock.settingsWrites).toEqual([]);
        expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Dettatura: una risposta persa resta visibile e la rilettura non ripete l’installazione', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    await installReadings(page, { current: ALL_LOCAL });
    let count = 0;
    let mode: 'invalid' | 'idle' | 'running' | 'done' = 'invalid';
    await page.route('**/api/local-voice/model', route => {
        if (route.request().method() === 'POST') {
            expect(route.request().postDataJSON()).toEqual({ command: 'start' });
            count++;
            return route.abort();
        }
        if (mode === 'invalid') return route.fulfill({ json: { phase: 'done' } });
        return route.fulfill({ json: { phase: mode, reason: null, received: mode === 'running' ? 45 : 0, total: 100,
            plan: { status: 'missing', source: 'archivio di prova', total: 100 } } });
    });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza#dettatura');
        const voice = page.getByRole('region', { name: 'Dettatura', exact: true });
        await expect(voice.getByRole('alert')).toContainText('Non riesco a verificare');
        await expect(voice).not.toContainText('installato');
        mode = 'idle';
        await voice.getByRole('button', { name: 'Verifica il modello' }).click();
        await voice.getByRole('button', { name: 'Installa il modello' }).click();
        await expect(voice.getByRole('alert')).toContainText('Il Mac non ha confermato');
        await expect(voice.getByRole('button', { name: 'Installa il modello' })).toHaveCount(0);
        mode = 'running';
        await voice.getByRole('button', { name: 'Verifica il modello' }).click();
        await expect(voice.getByRole('progressbar')).toHaveAttribute('value', '45');
        mode = 'done';
        await expect(voice.getByRole('status')).toContainText('installato');
        await expect(voice.getByRole('alert')).toHaveCount(0);
        expect(count).toBe(1);
    } finally { await mock.close(); }
});

test('Intelligenza: con ChatGPT, mandato con invio e rete locale la risposta elenca le uscite', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    await installReadings(page, { current: { chatgpt: 'connected', network: 'network-home-base', mandates: 'sending' } });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Invii abilitati');
        await expect(egress).toContainText('OpenAI con l’abbonamento ChatGPT');
        await expect(egress).toContainText('Agenti per le visite');
        await expect(egress).toContainText('iPhone e iPad in rete locale');
        await expect(egress).not.toContainText('Nessun invio abilitato');
        await expect(egress.locator('a[href="/settings/agenti"]')).toHaveAttribute('href', '/settings/agenti');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('2 canali esterni autorizzati');
        await expect(page.getByTestId('intelligence-row-document_synthesis')).toContainText('Solo se confermi l’invio');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('Secondo il mandato');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('1 autorizzazione attiva fino');
        await capture(page, 'uscite');
        await page.locator('#dettagli-tecnici > summary').click();
        const registry = page.getByTestId('fabric-egress-section');
        await expect(registry).toContainText('Uscita esterna chiusa per il registro');
        await expect(registry).toContainText('ChatGPT, le app desktop e gli agenti hanno autorizzazioni separate');
        await expect(page.getByTestId('fabric-venue-cloud')).not.toContainText('nessuna capacità usa servizi esterni');
        await expect(egress).toContainText('Invii abilitati');
        expect(mock.preferenceWrites).toEqual([]); expect(mock.blocked).toEqual([]);
    } finally { await mock.close(); }
});

test('Intelligenza: gli invii a OpenAI si consentono e si revocano, anche con due finestre aperte', async ({ page, baseURL }) => {
    test.setTimeout(120_000);
    requireSynthetic(baseURL);
    const scenario = { current: ALL_LOCAL };
    const writes: unknown[] = [];
    let refuse = false;
    const other = await page.context().newPage();
    const mocks = [];
    for (const view of [page, other]) {
        mocks.push(await installFunctionsMocks(view, baseURL, 'configured'));
        await installReadings(view, scenario);
        await view.route('**/api/settings/ai/chatgpt/ordinary/policy', route => {
            const body = route.request().postDataJSON();
            writes.push(body);
            if (refuse) return route.fulfill({ status: 503, json: { code: 'consent_stale' } });
            scenario.current = { ...ALL_LOCAL, chatgpt: body.enabled ? 'connected' : 'disconnected' };
            return route.fulfill({ json: ordinarySettings(body.enabled) });
        });
    }
    try {
        for (const view of [page, other]) {
            await bootstrapUnlockedSession(view, process.env.E2E_PIN || '1234');
            await openUnlockedDocument(view, '/settings/intelligenza');
        }
        const control = (view: Page) => view.getByTestId('openai-permission');
        const permission = control(page).getByRole('switch', { name: 'Consenti a queste tre funzioni di inviare dati a OpenAI', exact: true });
        const mirrored = control(other).getByRole('switch');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(permission).toHaveAttribute('aria-checked', 'false');
        await expect(mirrored).toHaveAttribute('aria-checked', 'false');
        await page.bringToFront();
        await permission.focus();
        await permission.press('Space');
        await expect(permission).toHaveAttribute('aria-checked', 'true');
        await expect(permission).toBeFocused();
        await expect(mirrored).toHaveAttribute('aria-checked', 'true');
        await expect(egress.locator('a[href="#invii-openai"]')).toHaveText('Gestisci il permesso');
        await capture(page, 'openai-consentito');
        refuse = true;
        await permission.click();
        await expect(control(page).getByRole('alert')).toContainText('non è stata salvata');
        await expect(permission).toHaveAttribute('aria-checked', 'true');
        refuse = false;
        await permission.click();
        await expect(permission).toHaveAttribute('aria-checked', 'false');
        await expect(mirrored).toHaveAttribute('aria-checked', 'false');
        await expect(control(page).getByRole('alert')).toHaveCount(0);
        await expect(egress).toContainText('Nessun invio abilitato');
        const command = { expectedRevision: ordinarySettings(false).revision, retention: 'chatgpt_service_terms_apply' };
        expect(writes).toEqual([{ ...command, enabled: true }, { ...command, enabled: false }, { ...command, enabled: false }]);
        for (const mock of mocks) { expect(mock.preferenceWrites).toEqual([]); expect(mock.blocked).toEqual([]); }
    } finally { for (const mock of mocks) await mock.close(); await other.close(); }
});

test('Intelligenza: una lettura fallita dice «Non letto» e mai «No» finché la rilettura non riesce', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await page.setViewportSize({ width: 1440, height: 1000 });
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    const scenario = { current: { ...ALL_LOCAL, network: 'failed', mandates: 'failed' } as Scenario };
    await installReadings(page, scenario);
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Verifica incompleta.');
        await expect(egress).toContainText('assistenti collegati, iPhone e iPad in rete locale');
        await expect(egress).not.toContainText('Nessun invio abilitato');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('Non letto');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('Canali esterni: non letto');
        await capture(page, 'lettura-fallita');
        scenario.current = ALL_LOCAL;
        await egress.getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(egress).toContainText('Nessun invio abilitato dalle impostazioni lette.');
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
        await expect(egress).toContainText('Invii abilitati');
        await expect(egress).toContainText('Agenti per le visite');
        await expect(egress).not.toContainText('Nessun invio abilitato');
        await expect(page.getByTestId('intelligence-row-agents')).toContainText('1 autorizzazione attiva fino');
        await expect(page.getByTestId('intelligence-who-answer')).toContainText('1 canale esterno autorizzato');
        scenario.current = { ...ALL_LOCAL, mandates: 'registrations-failed' };
        await page.getByTestId('intelligence-read-line').getByRole('button', { name: 'Rileggi', exact: true }).click();
        await expect(egress).toContainText('Verifica incompleta.');
        await expect(egress).toContainText('assistenti collegati');
        await expect(egress).not.toContainText('Nessun invio abilitato');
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
        await rereadSettings(page);
        await expect(insight).toBeDisabled();
        await expect(bar.getByRole('button', { name: 'Annulla', exact: true })).toBeDisabled();
        await expect(bar.getByRole('button', { name: 'Salvataggio…', exact: true })).toBeDisabled();
        releaseApply();
        await expect(page.getByTestId('settings-intelligence-section').getByRole('status').filter({ hasText: 'Impostazioni salvate.' })).toBeVisible();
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

test('Intelligenza: preferenze disponibili durante la prova locale, richieste minime e scadenza senza ricaricare', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    const mock = await installFunctionsMocks(page, baseURL, 'configured');
    await installReadings(page, { current: ALL_LOCAL });
    const probe = Promise.withResolvers<void>();
    const urls: string[] = [];
    page.on('request', request => urls.push(new URL(request.url()).pathname));
    await page.route('**/api/ai/fabric/observability', async route => {
        await probe.promise;
        await route.fallback();
    });
    let expiresAt = 0;
    await page.route('**/api/agent-mandates/registrations?view=permissions', route => {
        expiresAt ||= Date.now() + 2500;
        return route.fulfill({ json: [{ operations: ['chat.claude'], provider: 'anthropic', allowsClinicalEgress: true, revokedAt: null, expiresAt }] });
    });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, '/settings/intelligenza');
        await expect(page.getByRole('switch', { name: 'Quadro paziente', exact: true })).toBeEnabled();
        await expect(page.getByTestId('intelligence-read-line')).toContainText('Lettura');
        probe.resolve();
        const egress = page.getByTestId('intelligence-egress-answer');
        await expect(egress).toContainText('Claude Desktop');
        await expect(egress).not.toContainText('Agenti per le visite');
        await expect(egress).toContainText('Nessun invio abilitato');
        expect(urls.filter(url => ['/api/system/function-status', '/api/agent-mandates', '/api/settings/ai/chatgpt/status'].includes(url))).toEqual([]);
        expect(urls.filter(url => url === '/api/agent-mandates/registrations')).toHaveLength(2);
        await page.locator('#dettagli-tecnici summary').first().click();
        await expect.poll(() => urls.includes('/api/system/function-status')).toBe(true);
        await capture(page, 'dettagli-tecnici');
    } finally { probe.resolve(); await mock.close(); }
});

test('Intelligenza: la pagina legge le autorizzazioni e i canali OpenAI del server reale senza servizi remoti', async ({ page, baseURL }) => {
    requireSynthetic(baseURL);
    await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
    const [grants, settings] = await Promise.all([
        page.waitForResponse(res => res.url() === baseURL + '/api/agent-mandates/registrations?view=permissions'),
        page.waitForResponse(res => res.url() === baseURL + '/api/settings/ai/chatgpt/ordinary/settings'),
        openUnlockedDocument(page, '/settings/intelligenza'),
    ]);
    expect(grants.status()).toBe(200);
    expect(settings.status()).toBe(200);
    expect(await grants.json()).toEqual([]);
    expect((await settings.json()).schema).toBe('mediflow.chatgpt-ordinary-settings.v1');
    await expect(page.getByTestId('intelligence-read-line')).toContainText('Letto alle');
    await expect(page.getByTestId('intelligence-egress-answer')).toContainText('Nessun invio abilitato');
    await capture(page, 'installazione-pulita');
    await page.setViewportSize({ width: 390, height: 840 });
    const quick = page.getByRole('navigation', { name: 'Configura i canali' });
    await quick.getByRole('link', { name: 'Registra o trascrivi una visita' }).click();
    const voice = page.getByRole('region', { name: 'Dettatura', exact: true });
    await expect(voice).toBeInViewport();
    await expect(voice.getByRole('link', { name: 'Cerca un paziente' })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)).toBe(true);
    await voice.getByRole('link', { name: 'Cerca un paziente' }).click();
    await expect(page.locator('#ricerca-pazienti')).toBeFocused();
});
