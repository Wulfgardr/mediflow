import assert from 'node:assert/strict';
import test, { mock } from 'node:test';
import { registerHooks } from 'node:module';
import { createElement } from 'react';
import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import type { SissAction } from './siss-actions';
import { createSissPatientContextHandoff } from './siss-patient-context';
import { SISS_URLS } from './siss-urls';
import { syntheticDocument } from './test-fixtures/minimal-dom.ts';

registerHooks({
    resolve: (specifier, context, next) => ['@/components/ui/toast-provider', '@/lib/db'].includes(specifier)
        ? { url: 'synthetic:' + specifier, shortCircuit: true } : next(specifier, context),
    load: (url, context, next) => !url.startsWith('synthetic:') ? next(url, context) : { format: 'module', shortCircuit: true, source: url.endsWith('db')
        ? 'export const db = { sissHandoffs: { add: async row => { globalThis.syntheticDiary.push(row); } } };'
        : 'export const useToast = () => ({ showToast: toast => { globalThis.syntheticToasts.push(toast); } });' },
});

const codes: Record<string, string> = { uno: demoIdentifier(7), due: demoIdentifier(11) };
type Portal = { opener: unknown; closed: boolean; visited: string[]; blur(): void; focus(): void; close(): void; location: { href: string } };
const portals: Portal[] = [], copied: string[] = [], diary: { patientId: string }[] = [], toasts: { tone: string }[] = [];
Object.assign(globalThis, { syntheticDiary: diary, syntheticToasts: toasts, IS_REACT_ACT_ENVIRONMENT: false });
const { container } = syntheticDocument({ open: () => {
    const portal: Portal = { opener: null, closed: false, visited: [], blur() {}, focus() {}, close() { this.closed = true; },
        location: { get href() { return portal.visited.at(-1) ?? ''; }, set href(url: string) { portal.visited.push(url); } } };
    portals.push(portal);
    return portal;
} });

let clipboard: Promise<void> | undefined;
Object.defineProperty(globalThis, 'navigator', { configurable: true, value: { userAgent: 'synthetic', clipboard: { writeText: async (text: string) => { copied.push(text); await clipboard; } } } });

type Asked = { patientId: string; aborted(): boolean; answer(): Promise<void> };
const provider: Asked[] = [];
mock.method(globalThis, 'fetch', (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), '/api/siss/context');
    const { patientId, action }: { patientId: string; action: SissAction } = JSON.parse(String(init?.body)), slow = Promise.withResolvers<Response>();
    init?.signal?.addEventListener('abort', () => slow.reject(init.signal?.reason));
    provider.push({ patientId, aborted: () => init?.signal?.aborted ?? false, answer: async () => {
        slow.resolve(Response.json(await createSissPatientContextHandoff({ patientId, patientTaxCode: codes[patientId], identifierType: 'cf', action })));
        await settled();
    } });
    return slow.promise;
});
const settled = () => new Promise(resolve => setTimeout(resolve, 25));

const { useSissHandoff } = await import('../hooks/use-siss-handoff');
const { createRoot } = await import('react-dom/client');
const root = createRoot(container);
type Handoff = ReturnType<typeof useSissHandoff>;
let current: Handoff;
function Chart({ patientId, onHandoff }: { patientId: string; onHandoff(handoff: Handoff): void }) { onHandoff(useSissHandoff({ patientId })); return null; }
const show = async (patientId: string) => { root.render(createElement(Chart, { patientId, onHandoff: handoff => { current = handoff; } })); await settled(); };
const launch = async (action: SissAction = 'registry.lookup') => { void current.launch(action); await settled(); };
const visited = () => portals.flatMap(portal => portal.visited);

test.beforeEach(async () => {
    clipboard = undefined;
    await show('nessuno');
    for (const list of [portals, copied, diary, toasts, provider]) list.length = 0;
});
test.after(() => { root.unmount(); mock.restoreAll(); });

test('prima del gesto nessuna richiesta, poi una sola per la persona e il portale scelti', { timeout: 10_000 }, async () => {
    await show('uno');
    await show('due');
    assert.deepEqual([provider.length, portals.length, copied.length], [0, 0, 0]);
    await launch('fse.lookup');
    await launch('sgdt.lookup');
    assert.deepEqual([provider.map(({ patientId }) => patientId), visited()], [['due'], []]);
    await provider[0]!.answer();
    assert.deepEqual([visited(), copied, diary.map(({ patientId }) => patientId)], [[SISS_URLS.FSE], [codes.due], ['due']]);
});

test('senza una scheda il gesto non apre finestre e non chiede nulla', { timeout: 10_000 }, async () => {
    await show('');
    await launch('fse.lookup');
    assert.deepEqual([provider.length, portals.length, copied.length, diary.length], [0, 0, 0, 0]);
});

test('la risposta che arriva dopo il cambio di persona non apre il portale e non copia il codice', { timeout: 10_000 }, async () => {
    await show('uno');
    await launch();
    await show('due');
    assert.equal(provider[0]!.aborted(), true);
    await provider[0]!.answer();
    assert.deepEqual([visited(), copied, diary, toasts, portals.map(({ closed }) => closed)], [[], [], [], [], [true]]);
    assert.deepEqual([current.activeAction, current.feedback], [null, null]);
});

test('con le risposte invertite passa solo la persona corrente, anche tornando alla prima', { timeout: 10_000 }, async () => {
    await show('uno');
    await launch();
    await show('due');
    await launch();
    await provider[1]!.answer();
    await provider[0]!.answer();
    assert.deepEqual([visited(), copied, diary.map(({ patientId }) => patientId)], [[SISS_URLS.ANAGRAFE], [codes.due], ['due']]);
    await show('uno');
    assert.deepEqual([provider.length, current.feedback], [2, null]);
});

test('se la persona cambia mentre il codice va negli appunti il portale non si apre', { timeout: 10_000 }, async () => {
    const slow = Promise.withResolvers<void>();
    clipboard = slow.promise;
    await show('uno');
    await launch();
    await provider[0]!.answer();
    assert.deepEqual([copied, visited()], [[codes.uno], []]);
    await show('due');
    slow.resolve();
    await settled();
    assert.deepEqual([visited(), portals.map(({ closed }) => closed), diary, toasts], [[], [true], [], []]);
    clipboard = undefined;
    await launch();
    await provider[1]!.answer();
    assert.deepEqual([visited(), copied.at(-1), diary.map(({ patientId }) => patientId)], [[SISS_URLS.ANAGRAFE], codes.due, ['due']]);
});

test('Copia dal pannello: al cambio di scheda nessun ripiego né messaggio per la persona precedente', async t => {
    await show('uno');
    const slow = Promise.withResolvers<void>();
    clipboard = slow.promise;
    const create = t.mock.method(document, 'createElement');
    t.mock.method(console, 'warn', () => {});
    const attempt = current.copyField({ label: 'Codice fiscale', value: demoIdentifier(7) });
    await show('due');
    slow.reject(new Error('Copia interrotta'));
    await attempt;
    assert.equal(create.mock.calls.some(call => call.arguments[0] === 'textarea'), false);
    assert.deepEqual([copied, toasts], [[codes.uno], []]);
    clipboard = undefined;
    await current.copyField({ label: 'Codice fiscale', value: demoIdentifier(11) });
    assert.deepEqual([copied.at(-1), toasts.map(toast => toast.tone)], [codes.due, ['success']]);
});
