import { settingsClosure } from './fixtures/settings-closure-gallery';
import { expect, test, type Locator, type Page } from '@playwright/test';
import { mkdir, writeFile } from 'node:fs/promises';
import { buildFabricStatusSnapshot } from '../lib/ai-providers/fabric/status';
import { FABRIC_VENUES } from '../lib/ai-providers/fabric/contract';
import { parseFabricSnapshotPair } from '../lib/fabric-settings-view';
import { buildFunctionStatus } from '../lib/function-status';
import { readFunctionModelPreferences } from '../lib/ai-providers/fabric/function-model-preferences';
import { bootstrapUnlockedSession, openUnlockedDocument, assertNoHorizontalOverflow } from './utils';
import { installFunctionsEgressGuard } from './fixtures/settings-functions';
import { openBrowserZoomFixture } from './fixtures/browser-zoom';

const baseline = process.env.FABRIC_GOVERNANCE_BASELINE === '1';
const supplemental400 = process.env.FABRIC_GOVERNANCE_SUPPLEMENTAL_400 === '1';
const captureDirectory = () => process.env.FABRIC_GOVERNANCE_SCREENSHOTS || test.info().outputPath('screenshots');
const status = buildFabricStatusSnapshot({ ollama: () => ({ status: 'denied', reason: 'missing' }) });
const observability = { schemaVersion: 'mediflow.ai.fabric-observability.v1', fallback: 'denied_by_contract',
    observations: FABRIC_VENUES.map(venue => ({ venue, state: 'unknown', reason: 'not_probed' })) };
parseFabricSnapshotPair(status, observability);
const functions = buildFunctionStatus({ platform: 'synthetic',
    enabled: { patient_insight: false, smart_import: false, document_synthesis: false },
    ollamaLifecycle: 'missing', clinicalBinding: { state: 'unavailable', model: null },
    who: 'disabled' }, '2026-10-27T00:00:00.000Z');
const preferences = readFunctionModelPreferences({ settings: {}, ollamaLifecycle: { status: 'denied', reason: 'missing' } }, 'v2');
const ROUTE = { path: '/settings/intelligenza', surface: 'settings-intelligence-section' } as const;
type Scenario = 'pending' | 'status-error' | 'observation-error' | 'unauthorized' | 'forbidden' | 'ready';

async function capture(page: Page, target: Locator, name: string, frames: unknown[]) {
    const directory = captureDirectory();
    await target.scrollIntoViewIfNeeded();
    await expect(target).toBeVisible();
    const evidence = await target.evaluate(element => {
        const r = element.getBoundingClientRect(), inset = Math.min(8, r.width / 4, r.height / 4);
        const points = [[r.x + r.width / 2, r.y + r.height / 2], [r.x + inset, r.y + inset],
            [r.right - inset, r.y + inset], [r.x + inset, r.bottom - inset], [r.right - inset, r.bottom - inset]]
            .map(([x, y]) => { const hit = document.elementFromPoint(x, y); return { x, y, hit: hit === element || !!hit && element.contains(hit) }; });
        const scrollOwners = [];
        for (let p = element.parentElement; p; p = p.parentElement)
            if (p.scrollHeight > p.clientHeight && /auto|scroll/u.test(getComputedStyle(p).overflowY))
                scrollOwners.push({ tag: p.tagName, scrollTop: p.scrollTop });
        const style = getComputedStyle(element), root = document.documentElement;
        return { theme: root.classList.contains('dark') ? 'grafite' : 'giorno',
            palette: { color: style.color, background: style.backgroundColor, bodyBackground: getComputedStyle(document.body).backgroundColor,
                inkToken: getComputedStyle(root).getPropertyValue('--lume-ink').trim() },
            rect: { x: r.x, y: r.y, right: r.right, bottom: r.bottom }, viewport: { width: innerWidth, height: innerHeight },
            points, scrollOwners, text: element.textContent?.trim().slice(0, 600) };
    });
    await mkdir(directory, { recursive: true });
    const path = `${directory}/${name}.png`;
    await page.screenshot({ path, fullPage: false });
    frames.push({ name, path, ...evidence });
    await writeFile(`${directory}/${name.split('-')[0]}-${name.split('-')[1]}-frames.json`, JSON.stringify(frames, null, 2));
    expect(evidence.rect.x, name).toBeGreaterThanOrEqual(-1);
    expect(evidence.rect.y, name).toBeGreaterThanOrEqual(-1);
    expect(evidence.rect.right, name).toBeLessThanOrEqual(evidence.viewport.width + 1);
    expect(evidence.rect.bottom, name).toBeLessThanOrEqual(evidence.viewport.height + 1);
    expect(evidence.points.every(point => point.hit), `${name}: center and inset corners`).toBe(true);
    return evidence;
}

const route = 'fabric';
const scenarios: readonly Scenario[] = ['pending', 'status-error', 'observation-error', 'unauthorized', 'forbidden', 'ready'];
for (const scenario of scenarios) test(`${route} read state: ${scenario}`, async ({ baseURL }) => {
    test.setTimeout(90_000);
    test.skip(supplemental400 && scenario !== 'status-error', 'La verifica aggiuntiva al 400% copre lo stato di errore di Fabric.');
    if (!baseURL || new URL(baseURL).hostname !== '127.0.0.1' || new URL(baseURL).port === '3000'
        || process.env.MF085_SYNTHETIC_E2E !== '1' || !process.env.MEDIFLOW_DATA_DIR) throw Error('Owned synthetic loopback required');
    const zoom = await openBrowserZoomFixture(baseURL), page = zoom.page;
    const guard = await installFunctionsEgressGuard(page, baseURL);
    const calls: { path: string; method: string }[] = [], frames: unknown[] = [], observations: unknown[] = [], errors: string[] = [];
    let recovered = false;
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    page.on('pageerror', error => errors.push(error.message));
    const mocked = new Set(['/api/ai/fabric/status', '/api/ai/fabric/observability', '/api/system/function-status',
        '/api/settings/ai/chatgpt/ordinary/settings', '/api/local-voice/model',
        '/api/settings/ai/functions', '/api/agent-mandates/registrations', '/api/system/network-overview']);
    await page.route('**/api/**', async request => {
        const req = request.request(), url = new URL(req.url()), path = url.pathname, method = req.method();
        if (url.origin !== new URL(baseURL).origin || !mocked.has(path) || method !== 'GET') return request.fallback();
        calls.push({ path, method });
        if (path === '/api/settings/ai/chatgpt/ordinary/settings') return request.fulfill({ json: {
            schema: 'mediflow.chatgpt-ordinary-settings.v1', revision: 'sha256_' + 'a'.repeat(64), enabled: false,
            retention: 'chatgpt_service_terms_apply', lanes: {},
            preferences: Object.fromEntries(['document_synthesis', 'smart_import', 'patient_insight', 'treatment_reasoning']
                .map(id => [id, { use: 'local', model: null, effort: null }])) } });
        if (path === '/api/local-voice/model') return request.fulfill({ json: { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' } });
        if (path === '/api/system/function-status') return request.fulfill({ json: functions });
        if (path === '/api/settings/ai/functions') return request.fulfill({ json: preferences });
        if (path === '/api/agent-mandates/registrations') return request.fulfill({ json: [] });
        if (path === '/api/system/network-overview') return request.fulfill({ json: { session: { operatingMode: 'local-only' } } });
        if (scenario === 'pending') await gate;
        const failedPath = scenario === 'observation-error' ? '/api/ai/fabric/observability' : '/api/ai/fabric/status';
        if (!recovered && path === failedPath && ['status-error', 'observation-error', 'unauthorized', 'forbidden'].includes(scenario))
            return request.fulfill({ status: scenario === 'unauthorized' ? 401 : scenario === 'forbidden' ? 403 : 503,
                json: { error: 'Synthetic read failure' } });
        return request.fulfill({ json: path.endsWith('/status') ? status : observability });
    });
    try {
        await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
        await openUnlockedDocument(page, settingsClosure ? '/settings/ai' : ROUTE.path);
        await expect(page).toHaveURL(new URL(ROUTE.path, baseURL).href);
        const surface = page.getByTestId(ROUTE.surface);
        await expect(surface).toBeVisible();
        let target: Locator;
        const technical = surface.locator('summary').filter({ hasText: 'Dettagli tecnici: fornitori, sedi di esecuzione, uscite e registro' });
        await expect(technical.locator('..')).not.toHaveAttribute('open');
        const panel = surface.getByTestId('function-status-panel');
        await expect(panel).toHaveCount(0);
        expect(calls.filter(call => call.path === '/api/system/function-status')).toEqual([]);
        const marker = scenario === 'pending' ? surface.getByTestId('fabric-loading-state') : surface.getByTestId('fabric-error-state');
        if (scenario === 'ready') {
            await expect(marker).toHaveCount(0);
            await technical.click();
            await expect(panel).toContainText('Configurazione letta il');
            expect(calls.filter(call => call.path === '/api/system/function-status')).toHaveLength(1);
            await expect(surface.getByTestId('fabric-capability-registry')).toBeVisible();
            target = surface.getByTestId('fabric-provider-section').getByRole('heading').first();
        } else {
            await expect(marker).toHaveCount(1);
            if (baseline) await expect(marker).toBeHidden(); else await expect(marker).toBeVisible();
            if (scenario === 'unauthorized') await expect(marker).toContainText('Sessione non valida');
            if (scenario === 'forbidden') await expect(marker).toContainText('Registro non disponibile');
            observations.push({ stateNodeCount: await marker.count(), visibleAtClosedDetails: await marker.isVisible(),
                text: await marker.textContent(), providerSectionsVisible: await surface.getByTestId('fabric-provider-section').isVisible() });
            target = baseline ? technical : marker.locator('p').first();
        }
        if (supplemental400) {
            let dayColor: string | undefined;
            for (const theme of ['giorno', 'grafite']) {
                await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(4);
                await page.evaluate(theme => { document.documentElement.classList.toggle('dark', theme === 'grafite'); document.documentElement.dataset.theme = theme; }, theme);
                const supplementalTarget = surface.getByTestId('fabric-error-state').locator('p').nth(1);
                const evidence = await capture(page, supplementalTarget, `${route}-${scenario}-${theme}-zoom-400-paragraph`, frames);
                if (theme === 'giorno') dayColor = evidence.palette.color;
                else expect(evidence.palette.color).not.toBe(dayColor);
            }
            expect(guard.blocked).toEqual([]); expect(errors).toEqual([]);
            expect(calls.every(call => call.method === 'GET')).toBe(true);
            return;
        }
        await capture(page, target, `${route}-${scenario}-1440`, frames);
        const visualState = ['pending', 'status-error', 'unauthorized'].includes(scenario);
        const dayColors = new Map<number | string, string>();
        const additionalSizes = scenario === 'ready'
            ? [1440, 768, 390, 320, 'zoom-200', 'zoom-400'] : [1440, 768, 390, 'zoom-200'];
        const sizes = settingsClosure ? additionalSizes : [320, 'zoom-400'];
        if (visualState || settingsClosure) for (const theme of ['giorno', 'grafite']) for (const size of sizes) {
            await page.setViewportSize({ width: 1440, height: 1000 }); await zoom.setZoom(size === 'zoom-400' ? 4 : size === 'zoom-200' ? 2 : 1);
            if (typeof size === 'number') await page.setViewportSize({ width: size, height: 1000 });
            await page.evaluate(theme => { document.documentElement.classList.toggle('dark', theme === 'grafite'); document.documentElement.dataset.theme = theme; }, theme);
            const evidence = await capture(page, target, `${route}-${scenario}-${theme}-${size}`, frames);
            expect(evidence.theme).toBe(theme);
            if (theme === 'giorno') dayColors.set(size, evidence.palette.color);
            else expect(evidence.palette.color, `${route}-${scenario}-${size}: distinct computed theme color`).not.toBe(dayColors.get(size));
            if (process.env.SETTINGS_CLOSURE_BEFORE === '1') {
                const overflow = await surface.evaluate(element => element.scrollWidth - element.clientWidth);
                expect.soft(overflow, `${route}-${scenario}-${theme}-${size}: sconfinamento`).toBeLessThanOrEqual(1);
            } else await assertNoHorizontalOverflow(page, [{ label: route, selector: `[data-testid="${ROUTE.surface}"]` }]);
        }
        if (!baseline && (scenario === 'status-error' || scenario === 'observation-error')) {
            recovered = true;
            await marker.getByRole('button', { name: 'Rileggi il registro' }).click({ timeout: 3500 });
            await expect(marker).toHaveCount(0);
            await expect(surface.getByTestId('fabric-provider-section')).toHaveCount(1);
            await expect(panel).toHaveCount(0);
            expect(calls.filter(call => call.path === '/api/ai/fabric/status')).toHaveLength(2);
            expect(calls.filter(call => call.path === '/api/ai/fabric/observability')).toHaveLength(2);
        }
        expect(guard.blocked).toEqual([]); expect(errors).toEqual([]);
        expect(calls.every(call => call.method === 'GET')).toBe(true);
    } finally {
        release();
        const directory = captureDirectory();
        await mkdir(directory, { recursive: true });
        await writeFile(`${directory}/${route}-${scenario}-receipt.json`,
            JSON.stringify({ baseline, route, scenario, calls, observations, frames, blocked: guard.blocked, uiWrites: guard.mockedUiWrites, errors }, null, 2));
        await zoom.close();
    }
});
