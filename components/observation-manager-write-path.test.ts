import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { createRequire, registerHooks } from 'node:module';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { eq, sql } from 'drizzle-orm';
import { v4 } from 'uuid';
import { LOCKED_DATA_PLACEHOLDER } from '../lib/locked-field-guard';
import { clearAllSessions } from '../lib/security/server-session';
import { bindSyntheticArchiveSessions } from '../lib/security/web-auth-lifecycle-owner-test-fixture';
import { element, find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

const dataDir = mkdtempSync(join(tmpdir(), 'mediflow-observation-write-path-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
const authSeam = join(dataDir, 'auth.cjs');
const access = { denied: false };
Reflect.set(globalThis, Symbol.for(dataDir), access);
writeFileSync(authSeam, `const access=globalThis[Symbol.for(${JSON.stringify(dataDir)})];
exports.requireSession=async()=>access.denied?null:({id:'write-path-web',userId:'synthetic-admin',role:'admin',authChannel:'web'});
exports.unauthorizedResponse=()=>Response.json({error:'Unauthorized'},{status:401});`, { mode: 0o600 });
const hooks = registerHooks({
    resolve: (specifier, context, next) => specifier === '@/lib/security/server-auth' ? { url: pathToFileURL(authSeam).href, shortCircuit: true } : next(specifier, context),
    load: (url, context, next) => url.endsWith('.module.css') ? { shortCircuit: true, format: 'commonjs', source: 'exports.default = {}' } : next(url, context),
});
const { dbServer, openDbServer } = await import('../lib/db-server.ts');
const archiveGeneration = bindSyntheticArchiveSessions('write-path-web');
openDbServer();
const schema = await import('../lib/schema.ts');
const web = await import('../app/api/observations/route.ts');
const client = await import('../lib/db.ts');
const { readPatientSection } = await import('../lib/patient-opening.ts');
const { notifyDbChange, subscribeDbChange } = await import('../lib/live-query.ts');
const trend = await import('./measure-trend');
const range = await import('../lib/observation-range.ts');
const terminology = await import('../lib/terminology.ts');
const quadro = await import('../lib/patient-quadro.ts');
const prefill = await import('../lib/observation-prefill.ts');
const { formatCountLabel } = await import('../lib/format-count.ts');
const load = createRequire(import.meta.url);
const { default: ObservationManager }: typeof import('./observation-manager') = load('./observation-manager');
const { ConfirmProvider }: typeof import('./ui/confirm-dialog') = load('./ui/confirm-dialog');

const originalFetch = globalThis.fetch;
type Delivery = 'delivered' | 'reply lost' | 'never arrived' | 'server error' | 'truncated reply' | 'replayed' | 'denied' | 'stale archive';
type Transport = (deliver: () => Promise<Response>, init: RequestInit | undefined) => Promise<Response>;
const network: { transport: Transport | undefined; write: Delivery; read: 'delivered' | 'unavailable' | 'denied'; held: Promise<void> | undefined; sent: Array<Record<string, unknown>> } = { transport: undefined, write: 'delivered', read: 'delivered', held: undefined, sent: [] };
const lost = () => new TypeError('Failed to fetch');
async function answer(route: (request: Request) => Promise<Response>, request: Request, denied: boolean) {
    access.denied = denied;
    try { return await route(request); } finally { access.denied = false; }
}
globalThis.fetch = async (url, init) => {
    const method = init?.method ?? 'GET', write = network.write;
    assert.match(String(url), /^\/api\/observations(\?|$)/u);
    const request = () => new Request(`http://127.0.0.1${String(url)}`, { method, ...(typeof init?.body === 'string' ? { body: init.body } : {}),
        headers: { 'content-type': 'application/json', 'x-mediflow-archive-generation': write === 'stale archive' ? 'superseded' : archiveGeneration } });
    if (method === 'GET') {
        if (network.read === 'unavailable') throw lost();
        return answer(web.GET, request(), network.read === 'denied');
    }
    network.sent.push(JSON.parse(String(init?.body)));
    if (network.transport) return network.transport(() => answer(web.POST, request(), false), init);
    const held = network.held;
    if (write === 'never arrived') { await held; throw lost(); }
    if (write === 'replayed') await answer(web.POST, request(), false);
    const response = await answer(web.POST, request(), write === 'denied');
    await held;
    if (write === 'reply lost') throw lost();
    if (write === 'server error') return Response.json({ error: 'Failed to create observation' }, { status: 500 });
    if (write === 'truncated reply') return new Response('{"id":', { status: 201 });
    return response;
};
test.after(() => {
    globalThis.fetch = originalFetch;
    clearAllSessions(); dbServer.$client.close(); hooks.deregister();
    Reflect.deleteProperty(globalThis, Symbol.for(dataDir));
    rmSync(dataDir, { recursive: true, force: true });
});

let serial = 0;
function patient() {
    const id = `write-path-${++serial}`;
    dbServer.insert(schema.patients).values({ id, firstName: 'Synthetic', lastName: 'Patient', taxCode: `SYNTHETIC-${serial}` }).run();
    return id;
}
const rows = (patientId: string) => dbServer.select().from(schema.observations).where(eq(schema.observations.patientId, patientId)).orderBy(sql`rowid`).all();
const audits = (patientId: string) => {
    const ids = new Set(rows(patientId).map(row => row.id));
    return dbServer.select().from(schema.auditEvents).all().filter(event => event.subjectRef && ids.has(event.subjectRef)).map(event => event.eventType);
};
const allAudits = () => dbServer.select().from(schema.auditEvents).all().length;

const pass = (type: string) => (props: Record<string, unknown>) => element(type, props);
function call(handler: unknown, event: unknown): unknown {
    assert.ok(typeof handler === 'function');
    return handler(event);
}

function reactKey(patientId: string) {
    let key: string | null = null;
    function Probe() {
        key = ObservationManager({ patientId, records: [], observationsLoading: false, observationsError: null, refresh() {} }).key;
        return null;
    }
    renderToStaticMarkup(createElement(ConfirmProvider, null, createElement(Probe)));
    return key;
}

async function sheet(patientId: string) {
    const toasts: string[] = [], logged: unknown[] = [];
    const mount = (id: string) => {
        const props: Record<string, unknown> = { patientId: id, records: [], observationsLoading: false, observationsError: null, refresh() {} };
        const host = { querySelector: () => null };
        let formRef: { current: unknown } | undefined;
        const mounted = mountContract('components/observation-manager.tsx', 'default', {
            props, globals: { console: { ...console, error(...details: unknown[]) { logged.push(...details); } }, encodeURIComponent, Error },
            imports: {
                '@/lib/observation-range': range, '@/components/measure-trend': trend, '@/lib/terminology': terminology, '@/lib/patient-quadro': quadro,
                '@/lib/observation-prefill': prefill, '@/lib/format-count': { formatCountLabel }, '@/lib/db': client, '@/lib/live-query': { notifyDbChange }, uuid: { v4 },
                '@/components/ui/button': { Button: pass('button') }, '@/components/choice-field': { ChoiceField: pass('select') },
                '@/components/ui/view-state': { ViewState: (view: Record<string, unknown>) => element('p', { children: view.title }) }, '@/components/patient-sheet-menu': { PatientSheetMenu: () => null },
                '@/components/privacy-blur': { default: pass('span') }, '@/components/privacy-provider': { usePrivacyOptional: () => null },
                '@/components/kree8/collapsible-section': { CollapsibleSection: pass('section') },
                '@/components/ui/toast-provider': { useToast: () => ({ showToast: (toast: { title: string }) => { toasts.push(toast.title); } }) },
                '@/components/ui/confirm-dialog': { useConfirm: () => () => ({}) },
                '@/components/runtime-twin-design': { useRuntimeTwinPendingForm() {} },
            },
        });
        return {
            props, effects: mounted.effects,
            render() {
                const tree = mounted.render();
                const { ref } = find(tree, node => node.type === 'form').props;
                assert.ok(ref && typeof ref === 'object' && 'current' in ref);
                formRef = ref;
                ref.current = host;
                return tree;
            },
            unmount() { if (formRef) formRef.current = null; },
        };
    };
    let open = mount(patientId);
    const field = (name: string) => find(open.render(), node => [node.props.placeholder, node.props.label, node.props.type].includes(name) && ['input', 'select', 'textarea'].includes(String(node.type)));
    const reread = async () => {
        const { props } = open;
        try { Object.assign(props, { records: await readPatientSection(String(props.patientId), 'observations'), observationsError: null }); }
        catch (error) { props.observationsError = error; }
    };
    let changed = false;
    const unsubscribe = subscribeDbChange(() => { changed = true; }, ['observations']);
    const frozen = (matches: (node: TestNode) => boolean) => flatten(open.render()).some(node => node.type === 'fieldset' && node.props.disabled === true && flatten(node.props.children).some(matches));
    const labelled = (label: string) => (node: TestNode) => node.type === 'button' && text(node) === label;
    await reread();
    return {
        toasts, logged, reread,
        value: () => field('Es. 120').props.value,
        notice: () => flatten(open.render()).filter(node => node.props.role === 'status').map(node => text(node)).find(content => content.includes('Salvataggio da verificare')),
        page: () => text(open.render()),
        fieldsFrozen: () => frozen(node => node.props.placeholder === 'Es. 120'),
        actionFrozen: (label: string) => frozen(labelled(label)),
        press(label: string) {
            assert.equal(frozen(labelled(label)), false, label);
            call(find(open.render(), labelled(label)).props.onClick, {});
        },
        fill(values: { value: string; low?: string; high?: string; at?: string; notes?: string }) {
            call(field('Parametro').props.onChange, { target: { value: '2339-0' } });
            for (const [name, typed] of [['Es. 120', values.value], ['Es. 70', values.low ?? ''], ['Es. 110', values.high ?? ''], ['datetime-local', values.at ?? '2026-05-02T09:30'],
                ['Contesto della misura, paziente a riposo, ecc.', values.notes ?? '']] as const) {
                call(field(name).props.onChange, { target: { value: typed } });
            }
        },
        link(servicePrescriptionItemId: string) {
            open.props.prefill = { requestId: servicePrescriptionItemId, codeSystem: 'LOINC', code: '2339-0', servicePrescriptionItemId,
                servicePrescriptionItem: { id: servicePrescriptionItemId, serviceName: 'Synthetic service', prescriptionDate: '2026-04-01' } };
            open.render();
            for (const effect of [...open.effects]) effect();
        },
        async register() {
            changed = false;
            await call(find(open.render(), node => node.type === 'form').props.onSubmit, { preventDefault() {} });
            if (changed) await reread();
        },
        async move(next: string) {
            if (reactKey(String(open.props.patientId)) === reactKey(next)) open.props.patientId = next;
            else { open.unmount(); open = mount(next); }
            await reread();
        },
        lock() { open.unmount(); },
        async unlock() { open = mount(String(open.props.patientId)); await reread(); },
        cells: () => flatten(open.render()).filter(node => node.type === 'td').map(node => text(node).replace(/\s+/gu, ' ').trim()),
        unsubscribe,
    };
}

function hold() {
    let release = () => {};
    network.held = new Promise(resolve => { release = resolve; });
    return () => { network.held = undefined; release(); };
}

function serviceItem(patientId: string) {
    const id = `service-${++serial}`;
    dbServer.insert(schema.servicePrescriptions).values({ id, patientId, prescribedAt: new Date(2026, 3, 1), serviceName: 'Synthetic service' }).run();
    dbServer.insert(schema.servicePrescriptionItems).values({ id, patientId, prescriptionId: id, serviceName: 'Synthetic service' }).run();
    return id;
}

test.beforeEach(() => { client.db.setKey(null); Object.assign(network, { transport: undefined, write: 'delivered', read: 'delivered', held: undefined, sent: [] }); });

const FAILED = 'Salvataggio osservazione fallito', UNCONFIRMED = 'Esito del salvataggio non confermato';
const EMPTY = 'Svuota il modulo', ANOTHER = 'Usa i dati per una nuova misura';

test('a result copied from a report is stored, audited and read back with its date, signal and variation', async () => {
    for (const [typed, stored, signal, variation] of [['11,5', '11.5', '▲ Alto', '+4,3'], ['3,5', '3.5', '▼ Basso', '-3,7']] as const) {
        const id = patient(), view = await sheet(id);
        view.fill({ value: '7,2', low: '4,125', high: '10,125', at: '2026-04-10T08:00' });
        await view.register();
        view.fill({ value: typed, low: '4,125', high: '10,125' });
        await view.register();
        assert.deepEqual(rows(id).map(row => [row.value, row.refLow, row.refHigh, row.unitCode, row.source, row.observedAt.getTime()]), [
            ['7.2', '4,125', '10,125', 'mg/dL', 'manual', new Date(2026, 3, 10, 8).getTime()],
            [stored, '4,125', '10,125', 'mg/dL', 'manual', new Date(2026, 4, 2, 9, 30).getTime()],
        ]);
        assert.deepEqual(audits(id), ['observation.created', 'observation.created']);
        const [, value, date, change] = view.cells();
        assert.ok(value?.includes(typed) && value.endsWith(signal), value);
        assert.equal(date, '02/05/2026');
        assert.equal(change?.replaceAll(' ', ''), variation);
        assert.deepEqual(view.toasts, []);
        view.unsubscribe();
    }
});

test('only a receipt closes the form: a stored row with the same id and value does not', async () => {
    for (const write of ['reply lost', 'server error', 'truncated reply', 'replayed', 'never arrived'] as const) {
        const id = patient(), view = await sheet(id), arrived = write === 'never arrived' ? 0 : 1;
        network.sent = [];
        view.fill({ value: '11,5' });
        network.write = write;
        await view.register();
        assert.deepEqual([rows(id).length, network.sent.length, view.toasts, view.value()], [arrived, 1, [UNCONFIRMED], '11,5'], write);
        assert.match(view.notice() ?? '', /Cerca la misura nell’elenco/u, write);
        assert.equal(view.cells().some(cell => cell.startsWith('11,5')), arrived === 1, write);
        network.write = 'delivered';
        await view.register();
        assert.deepEqual([rows(id).length, audits(id)], [1, ['observation.created']], write);
        assert.equal(network.sent[1]?.id, network.sent[0]?.id, write);
        assert.deepEqual([view.value(), view.notice() === undefined], arrived ? ['11,5', false] : ['', true], write);
        view.unsubscribe();
    }
});

test('after the check, an equal measure can be entered again or sent from the kept form', async () => {
    for (const choice of [EMPTY, ANOTHER]) {
        const id = patient(), view = await sheet(id);
        view.fill({ value: '11,5' });
        network.write = 'reply lost';
        await view.register();
        network.write = 'delivered';
        network.sent = [];
        view.press(choice);
        assert.deepEqual([view.notice(), view.value(), network.sent.length, rows(id).length], [undefined, choice === EMPTY ? '' : '11,5', 0, 1], choice);
        if (choice === EMPTY) view.fill({ value: '11,5' });
        await view.register();
        assert.deepEqual([rows(id).map(row => row.value), audits(id).length, view.value()], [['11.5', '11.5'], 2, ''], choice);
        view.unsubscribe();
    }
});

test('content that differs from the stored row is kept and never reported as stored', async () => {
    for (const change of ['corrected in the form', 'edited elsewhere', 'binned'] as const) {
        const id = patient(), view = await sheet(id), typed = change === 'corrected in the form' ? '5,8' : '8,5';
        view.fill({ value: '8,5' });
        network.write = 'reply lost';
        await view.register();
        network.write = 'delivered';
        if (change === 'corrected in the form') view.fill({ value: typed });
        else dbServer.update(schema.observations).set(change === 'binned' ? { deletedAt: new Date(), version: 2 } : { value: '9.9', version: 2 }).where(eq(schema.observations.patientId, id)).run();
        const before = rows(id);
        await view.register();
        assert.deepEqual([rows(id), view.value(), view.notice() !== undefined], [before, typed, true], change);
        view.press(ANOTHER);
        await view.register();
        assert.deepEqual([rows(id).map(row => row.value), view.value()], [[before[0]?.value, typed.replace(',', '.')], ''], change);
        view.unsubscribe();
    }
});

test('a correction made before the first request arrived is stored once, as corrected', async () => {
    const id = patient(), view = await sheet(id);
    view.fill({ value: '8,5' });
    network.write = 'never arrived';
    await view.register();
    network.write = 'delivered';
    view.fill({ value: '5,8' });
    await view.register();
    assert.deepEqual([rows(id).map(row => row.value), audits(id), view.value(), view.notice()], [['5.8'], ['observation.created'], '', undefined]);
    view.unsubscribe();
});

test('an explicit refusal writes nothing and is reported as a failure', async () => {
    for (const refusal of ['binned patient', 'denied', 'stale archive', 'locked notes'] as const) {
        const id = patient(), view = await sheet(id), before = allAudits();
        network.sent = [];
        if (refusal === 'binned patient') dbServer.update(schema.patients).set({ deletedAt: new Date() }).where(eq(schema.patients.id, id)).run();
        else if (refusal !== 'locked notes') network.write = refusal;
        view.fill({ value: '11,5', ...(refusal === 'locked notes' ? { notes: 'Synthetic note' } : {}) });
        await view.register();
        assert.deepEqual([rows(id).length, allAudits(), view.toasts, view.value(), view.notice()], [0, before, [FAILED], '11,5', undefined], refusal);
        assert.equal(network.sent.length, refusal === 'locked notes' ? 0 : 1, refusal);
        dbServer.update(schema.patients).set({ deletedAt: null }).where(eq(schema.patients.id, id)).run();
        network.write = 'delivered';
        view.fill({ value: '11,5' });
        await view.register();
        assert.deepEqual([rows(id).length, audits(id), view.value()], [1, ['observation.created'], ''], refusal);
        view.unsubscribe();
    }
});

test('a refused second request does not settle the first one', async () => {
    const id = patient(), view = await sheet(id);
    view.fill({ value: '11,5' });
    network.write = 'reply lost';
    await view.register();
    network.write = 'denied';
    await view.register();
    assert.deepEqual([rows(id).length, view.toasts, view.value(), view.notice() !== undefined], [1, [UNCONFIRMED, FAILED], '11,5', true]);
    view.unsubscribe();
});

test('without a readable list the outcome cannot be settled, whether reading was denied or failed', async () => {
    for (const [read, message] of [['denied', 'La lettura delle misure non è disponibile.'], ['unavailable', 'Impossibile leggere le misure.']] as const) {
        const id = patient(), view = await sheet(id);
        network.sent = [];
        view.fill({ value: '11,5' });
        Object.assign(network, { write: 'reply lost', read });
        await view.register();
        assert.match(view.notice() ?? '', /Attendi che l’elenco delle misure sia leggibile/u, read);
        assert.ok(view.page().includes(message), read);
        assert.deepEqual([EMPTY, ANOTHER].map(view.actionFrozen), [true, true], read);
        assert.deepEqual([view.toasts, network.sent.length, view.value()], [[UNCONFIRMED], 1, '11,5'], read);
        network.read = 'delivered';
        await view.reread();
        assert.match(view.notice() ?? '', /Cerca la misura nell’elenco/u, read);
        assert.deepEqual([EMPTY, ANOTHER].map(view.actionFrozen), [false, false], read);
        view.unsubscribe();
    }
});

test('the fields cannot change while their measure is being sent', async () => {
    const id = patient(), view = await sheet(id), release = hold();
    view.fill({ value: '8,5' });
    const pending = view.register();
    assert.equal(view.fieldsFrozen(), true);
    release();
    await pending;
    assert.deepEqual([view.fieldsFrozen(), view.value(), rows(id).length], [false, '', 1]);
    view.unsubscribe();
});

test('a late outcome leaves every sheet opened afterwards alone, including the same one', async () => {
    for (const write of ['delivered', 'reply lost', 'denied'] as const) for (const path of ['A-B', 'A-B-A', 'lock'] as const) {
        const first = patient(), second = patient(), view = await sheet(first), release = hold(), name = `${write} ${path}`;
        network.write = write;
        view.fill({ value: '8,5' });
        const pending = view.register();
        if (path === 'lock') view.lock();
        else await view.move(second);
        if (path === 'A-B-A') await view.move(first);
        const target = path === 'A-B' ? second : first;
        if (path !== 'lock') {
            assert.equal(view.value(), '', name);
            view.fill({ value: '6,5' });
        }
        release();
        await pending;
        if (path === 'lock') {
            await view.unlock();
            assert.equal(view.value(), '', name);
            view.fill({ value: '6,5' });
        }
        assert.deepEqual([view.toasts, view.notice(), view.value(), view.fieldsFrozen()], [[], undefined, '6,5', false], name);
        Object.assign(network, { write: 'delivered', sent: [] });
        await view.register();
        assert.deepEqual(network.sent.map(body => [body.patientId, body.value]), [[target, 6.5]], name);
        const arrived = write === 'denied' ? [] : ['8.5'];
        assert.deepEqual([rows(first).map(row => row.value), rows(second).map(row => row.value)], path === 'A-B' ? [arrived, ['6.5']] : [[...arrived, '6.5'], []], name);
        view.unsubscribe();
    }
});

test('an unverified measure stays with its patient', async () => {
    const first = patient(), second = patient(), view = await sheet(first);
    view.fill({ value: '8,5' });
    network.write = 'reply lost';
    await view.register();
    network.write = 'delivered';
    await view.move(second);
    assert.deepEqual([view.notice(), view.value()], [undefined, '']);
    view.fill({ value: '6,5' });
    await view.register();
    assert.notEqual(network.sent[1]?.id, network.sent[0]?.id);
    assert.deepEqual([rows(first).map(row => row.value), rows(second).map(row => row.value)], [['8.5'], ['6.5']]);
    view.unsubscribe();
});

test('the linked service survives an unverified outcome and a foreign one is refused', async () => {
    const id = patient(), view = await sheet(id), item = serviceItem(id);
    view.link(item);
    view.fill({ value: '11,5' });
    network.write = 'never arrived';
    await view.register();
    assert.ok(view.page().includes('Synthetic service'));
    network.write = 'delivered';
    await view.register();
    assert.deepEqual(rows(id).map(row => row.servicePrescriptionItemId), [item]);
    assert.equal(view.page().includes('Synthetic service'), false);
    view.link(serviceItem(patient()));
    view.fill({ value: '6,5' });
    await view.register();
    assert.deepEqual([rows(id).length, view.toasts, view.notice()], [1, [UNCONFIRMED, FAILED], undefined]);
    view.unsubscribe();
});

async function redirected(receipt: Response, init: RequestInit | undefined) {
    const body = await receipt.text();
    const server = createServer((request, reply) => {
        if (request.url === '/receipt') reply.writeHead(201, { 'content-type': 'application/json' }).end(body);
        else reply.writeHead(303, { location: '/receipt' }).end();
    }).listen(0, '127.0.0.1');
    await once(server, 'listening');
    const address = server.address();
    assert.ok(address && typeof address === 'object');
    try {
        const response = await originalFetch(`http://127.0.0.1:${address.port}/`, init);
        return new Response(await response.text(), { status: response.status });
    } finally { server.closeAllConnections(); server.close(); }
}

test('the form closes only on the 201 receipt of this very measure', async () => {
    const receipt = (status: number, change: (stored: Record<string, unknown>) => unknown): Transport =>
        async deliver => Response.json(change(await (await deliver()).json()), { status });
    const replies: Array<[string, boolean, Transport]> = [
        ['untouched', true, deliver => deliver()],
        ['rebuilt', true, receipt(201, stored => ({ id: stored.id, version: stored.version }))],
        ['another id', false, receipt(201, stored => ({ ...stored, id: 'another-measure' }))],
        ['no id', false, receipt(201, ({ version }) => ({ version }))],
        ['version 2', false, receipt(201, stored => ({ ...stored, version: 2 }))],
        ['version as text', false, receipt(201, stored => ({ ...stored, version: '1' }))],
        ['no version', false, receipt(201, ({ id }) => ({ id }))],
        ['null', false, receipt(201, () => null)],
        ['list', false, receipt(201, stored => [stored])],
        ['status 200', false, receipt(200, stored => stored)],
        ['status 202', false, receipt(202, stored => stored)],
        ['empty body', false, async deliver => { await deliver(); return new Response('', { status: 201 }); }],
        ['status 204', false, async deliver => { await deliver(); return new Response(null, { status: 204 }); }],
        ['redirected', false, async (deliver, init) => redirected(await deliver(), init)],
    ];
    for (const [name, confirmed, transport] of replies) {
        const id = patient(), view = await sheet(id);
        Object.assign(network, { transport, sent: [] });
        view.fill({ value: '11,5' });
        await view.register();
        assert.deepEqual([view.value(), view.toasts, view.notice() === undefined], confirmed ? ['', [], true] : ['11,5', [UNCONFIRMED], false], name);
        assert.deepEqual([rows(id).length, audits(id), network.sent.length], [1, ['observation.created'], 1], name);
        view.unsubscribe();
    }
});

test('only the refusals of this route count as refusals, and no reply body reaches the log', async () => {
    const replaced = { code: 'ARCHIVE_REPLACED' }, misleading = 'Failed to add item: 400 synthetic-echo';
    for (const [status, body, outcome] of [
        ...[400, 401, 403, 404, 413, 421, 422].map(refused => [refused, { error: misleading }, FAILED] as const),
        [409, replaced, FAILED], [400, '<p>synthetic-echo</p>', FAILED],
        [409, { error: 'Conflict' }, UNCONFIRMED], [409, { error: misleading }, UNCONFIRMED], [409, '<p>synthetic-echo</p>', UNCONFIRMED],
        ...[408, 425, 429, 500, 503].map(unknown => [unknown, { ...replaced, error: misleading }, UNCONFIRMED] as const),
        [201, '<p>synthetic-echo</p>', UNCONFIRMED],
    ] as const) {
        const id = patient(), view = await sheet(id), name = `${status} ${JSON.stringify(body)}`;
        Object.assign(network, { transport: async () => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status }), sent: [] });
        view.fill({ value: '11,5' });
        await view.register();
        assert.deepEqual([view.toasts, view.value(), view.notice() === undefined, network.sent.length], [[outcome], '11,5', outcome === FAILED, 1], name);
        assert.equal(view.logged.length, 2, name);
        assert.doesNotMatch(view.logged.map(String).join(' '), /synthetic-echo|11[.,]5/u, name);
        view.unsubscribe();
    }
});

const sessionKey = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);

test('a measure is never sent once the session that was encrypting it has ended', async () => {
    for (const next of ['locked', 'replaced', 'same'] as const) for (const notes of ['', 'Synthetic note']) {
        const key = await sessionKey(), other = next === 'replaced' ? await sessionKey() : null, name = `${next} ${notes}`;
        client.db.setKey(key);
        const id = patient(), view = await sheet(id), before = allAudits();
        network.sent = [];
        view.fill({ value: '11,5', notes });
        const pending = view.register();
        if (next !== 'same') client.db.setKey(other);
        await pending;
        const sent = next === 'same' ? 1 : 0;
        assert.deepEqual([network.sent.length, rows(id).length, allAudits() - before], [sent, sent, sent], name);
        assert.deepEqual([view.toasts, view.value(), view.notice()], sent ? [[], '', undefined] : [[FAILED], '11,5', undefined], name);
        if (sent && notes) assert.match(rows(id)[0]?.notes ?? '', /^ENC:/u);
        view.unsubscribe();
    }
});

test('a receipt that arrives after the session has ended confirms nothing, a refusal still holds', async () => {
    for (const next of ['locked', 'replaced'] as const) for (const write of ['delivered', 'denied'] as const) {
        const other = next === 'replaced' ? await sessionKey() : null, name = `${next} ${write}`;
        client.db.setKey(await sessionKey());
        const id = patient(), view = await sheet(id);
        Object.assign(network, { write: 'delivered', sent: [] });
        network.write = write;
        view.fill({ value: '11,5' });
        const release = hold(), pending = view.register();
        while (network.sent.length === 0) await new Promise(resolve => setImmediate(resolve));
        client.db.setKey(other);
        release();
        await pending;
        const arrived = write === 'delivered' ? 1 : 0;
        assert.deepEqual([rows(id).length, network.sent.length, view.value()], [arrived, 1, '11,5'], name);
        assert.deepEqual([view.toasts, view.notice() === undefined], [[arrived ? UNCONFIRMED : FAILED], !arrived], name);
        view.unsubscribe();
    }
});

test('a note that this session could not read is refused before sending', async () => {
    client.db.setKey(await sessionKey());
    const id = patient(), view = await sheet(id);
    network.sent = [];
    view.fill({ value: '11,5', notes: LOCKED_DATA_PLACEHOLDER });
    await view.register();
    assert.deepEqual([network.sent.length, rows(id).length, view.toasts, view.value(), view.notice()], [0, 0, [FAILED], '11,5', undefined]);
    view.unsubscribe();
});
