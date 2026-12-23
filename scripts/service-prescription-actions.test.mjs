import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import vm from 'node:vm';
import ts from 'typescript';
import * as transitions from '../lib/clinical-status-transitions.ts';

const item = { id: 'first', patientId: 'p', prescriptionId: 'rx', serviceName: 'Esame', version: 1, status: 'booked', ordinal: 1 };
const next = { ...item, version: 2, status: 'report_received' };
const flush = () => new Promise(resolve => setImmediate(resolve));
const jsx = (type, props) => ({ type, props });
function nodes(tree) {
    if (Array.isArray(tree)) return tree.flatMap(nodes);
    if (!tree?.props) return [];
    return [tree, ...nodes(tree.props.children)];
}
const button = tree => nodes(tree).find(node => node.type === 'Button');
const statusText = tree => nodes(tree).find(node => node.props.role === 'status')?.props.children;
const alert = tree => nodes(tree).find(node => node.props.role === 'alert')?.props.children;

function fixture({ ok = true, status = ok ? 200 : 409, retained = 1, items = [item], reopenedAs = 'prescribed' } = {}) {
    let cursor = 0;
    const calls = [], changes = [], state = [], inserted = [], refreshed = [], notices = [];
    const hooks = {
        useState(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
            return [state[index], value => { state[index] = value; }];
        },
        useMemo: compute => compute(), useRef: current => ({ current }), useEffect() {}, useId: () => 'form',
    };
    const db = {};
    function load(name) {
        const exports = {};
        const source = readFileSync(new URL(name, import.meta.url), 'utf8');
        const code = ts.transpileModule(source, { compilerOptions: {
            target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
        } }).outputText;
        vm.runInNewContext(code, {
            exports,
            require(path) {
                if (path === '@/lib/live-query') return {
                    notifyDbChange: table => changes.push(table), useLiveQuery: () => undefined,
                    useLiveQueryState: (_query, _deps, _initial, [table]) => ({
                        data: table === 'service_prescription_items' ? items : [], loading: table === 'service_prescription_items',
                        error: table === 'service_prescription_items' ? 'failed' : null, refresh: () => refreshed.push(table),
                    }),
                };
                if (path === 'react') return hooks;
                if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
                if (path === '@/lib/clinical-status-transitions') return transitions;
                if (path === './service-prescription-manager') return manager;
                return { default: {}, db, Button: 'Button', useConfirm() {}, useRuntimeTwinPendingForm() {}, tooltipProps() {},
                    writeFailureMessage: (_, fallback) => fallback, formatCountLabel() {}, catalogMatchStatusSignal() {},
                    notifyDbChange: table => changes.push(table) };
            },
            fetch: async (url, request) => {
                calls.push({ url, method: request.method, ...JSON.parse(request.body) });
                return { status, ok, json: async () => ({ success: true, retained, reopenedAs }) };
            },
        });
        return exports;
    }
    const manager = load('../components/service-prescription-manager.tsx');
    return {
        calls, changes, inserted, refreshed, notices,
        register() { return load('../lib/hooks/use-patient-registers.ts').useServiceRegister('p'); },
        action(row, props = {}) { cursor = 0; return manager.ReportAction({ item: row, ...props }); },
        confirmation(row, notice) { return manager.ReportConfirmation({ item: row, notice, onNotice: value => notices.push(value) }); },
        prescription() {
            cursor = 0;
            return manager.default({ patientId: 'p', register: { items, data: [{ ...item, id: 'rx' }] } });
        },
        group(prescribedAt = new Date(2026, 9, 15)) {
            const rows = [item, { ...item, id: 'second', ordinal: 2 }];
            const loops = rows.map(row => ({ sourceRef: { id: row.id }, status: { elapsedDays: 20 }, label: row.serviceName }));
            return load('../components/attention-group.tsx').AttentionGroup({
                onInsertResult: loop => inserted.push(loop.sourceRef.id), group: { prescribedAt, loops }, items: new Map(rows.map(row => [row.id, row])),
            });
        },
    };
}

test('a successful click stays disabled until the new version arrives', async () => {
    const view = fixture();
    button(view.action(item)).props.onClick({ detail: 1 });
    await flush();
    assert.equal(button(view.action(item)).props.disabled, true);
    assert.equal(button(view.action(next)).props.disabled, false);
});

test('a second click on the refreshed button cannot undo a receipt', async () => {
    const view = fixture();
    button(view.action(item)).props.onClick({ detail: 1 });
    await flush();
    button(view.action(next)).props.onClick({ detail: 2 });
    await flush();
    assert.deepEqual(view.calls.map(call => call.reportAction), ['receive']);
    button(view.action(next)).props.onClick({ detail: 0 });
    await flush();
    assert.deepEqual(view.calls.map(call => call.reportAction), ['receive', 'reopen']);
});

test('a conflict survives rereading the item until the next gesture', async () => {
    const view = fixture({ ok: false });
    button(view.action(item)).props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.action(item)), /cambiata/u);
    assert.match(alert(view.action(next)), /cambiata/u);
    assert.equal(alert(view.action({ ...next, id: 'other' })), undefined);
    button(view.action(next)).props.onClick({ detail: 1 });
    assert.equal(alert(view.action(next)), undefined);
    await flush();
    assert.ok(button(view.action({ ...item, reportReceivedAt: new Date() })));
});

for (const ok of [true, false]) test('whole cancellation explains retained items or refusal and reloads ' + ok, async () => {
    const view = fixture({ ok, items: [{ ...item, status: 'performed' }] });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick({ detail: 1 });
    await flush();
    if (ok) assert.match(statusText(view.prescription()), /1 voce/i);
    else assert.match(alert(view.prescription()), /non confermat/i);
    assert.ok(view.changes.includes('service_prescriptions'));
    assert.ok(view.changes.includes('service_prescription_items'));
});

test('same-name exams retain text and distinct accessible commands', () => {
    const view = fixture();
    const rows = nodes(view.group());
    const insert = rows.filter(node => node.type === 'button');
    assert.deepEqual(insert.map(node => node.props.children), ['Inserisci risultato', 'Inserisci risultato']);
    assert.equal(rows.filter(node => node.type === 'span' && node.props.children === 'Esame').length, 2);
    const reports = rows.filter(node => node.type?.name === 'ReportAction').map(node => button(node.type(node.props)));
    assert.equal(new Set([...insert, ...reports].map(node => node.props['aria-label'])).size, 4);
});

test('standalone undo identifies the exam without inventing a row number', () => {
    assert.equal(button(fixture().action({ ...next, ordinal: 0 })).props['aria-label'], 'Riapri Esame');
});

test('report PUTs use the displayed id, patient and version, including undo', async () => {
    const view = fixture();
    for (const row of [item, next]) {
        button(view.action({ ...row, id: 'second/id', patientId: 'other' })).props.onClick({ detail: 1 });
        await flush();
    }
    assert.deepEqual(view.calls, ['receive', 'reopen'].map((reportAction, index) => ({
        url: '/api/service-prescription-items/second%2Fid', method: 'PUT', patientId: 'other', version: index + 1, reportAction,
    })));
});

test('a server error leaves the action retryable', async () => {
    const view = fixture({ ok: false, status: 500 });
    button(view.action(item)).props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.action(item)), /non confermata/u);
    assert.equal(button(view.action(item)).props.disabled, false);
    assert.deepEqual(view.changes, ['service_prescriptions', 'service_prescription_items']);
});

test('saving follows the visible label and receipt moves focus to undo', async () => {
    const view = fixture();
    button(view.action(item)).props.onClick({ detail: 1 });
    const saving = button(view.action(item));
    assert.equal(saving.props.children, 'Salvataggio…');
    assert.ok(saving.props['aria-label'].startsWith(saving.props.children));
    await flush();
    assert.equal(button(view.action(next)).props.autoFocus, true);
});

test('a second row opens its own result and both actions distinguish prescriptions by date', () => {
    const view = fixture();
    for (const year of [2025, 2026]) {
        const rows = nodes(view.group(new Date(year, 9, 15)));
        const inserts = rows.filter(node => node.type === 'button');
        inserts[1].props.onClick();
        const reports = rows.filter(node => node.type?.name === 'ReportAction').map(node => button(node.type(node.props)));
        for (const node of [...inserts, ...reports]) assert.ok(node.props['aria-label'].includes('15/10/' + year));
    }
    assert.deepEqual(view.inserted, ['second', 'second']);
});

test('a failed item read is visible and retry reads both tables', () => {
    const view = fixture();
    const register = view.register();
    assert.equal(register.error, 'failed');
    assert.equal(register.loading, true);
    assert.deepEqual(register.items, [item]);
    register.refresh();
    assert.deepEqual(view.refreshed.sort(), ['service_prescription_items', 'service_prescriptions']);
});

for (const retained of [0, 2]) test('whole cancellation reports the server count ' + retained, async () => {
    const view = fixture({ retained, items: [item, { ...item, id: 'second' }] });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick({ detail: 1 });
    await flush();
    assert.equal(view.calls[0].url, '/api/service-prescriptions/rx');
    assert.equal(view.calls[0].method, 'PUT');
    assert.equal(view.calls[0].version, 1);
    assert.deepEqual(view.calls[0].items, [{ id: item.id, version: 1 }, { id: 'second', version: 1 }]);
    if (retained) assert.match(statusText(view.prescription()), /2 voci/u);
    else assert.equal(statusText(view.prescription()), 'Ricetta annullata.');
});

for (const label of ['Segna eseguita', 'Referto ricevuto', 'Annulla prestazione']) test('ignore a second click on ' + label, async () => {
    const view = fixture();
    const action = nodes(view.prescription()).find(node => node.props.children === label);
    for (const detail of [1, 2]) action.props.onClick({ detail });
    await flush();
    assert.equal(view.calls.length, 1);
});

for (const [reopenedAs, label] of [['prescribed', 'Prescritta'], ['booked', 'Prenotata'], ['performed', 'Eseguita']])
    test('permanent confirmation and undo with the assigned status ' + label, async () => {
        const view = fixture({ reopenedAs });
        const row = { ...next, reportReceivedAt: new Date(2026, 9, 15) };
        assert.equal(view.confirmation().props.role, 'status');
        const confirmation = view.confirmation(row, { id: row.id, prescribedAt: new Date(2026, 8, 12) });
        const undo = nodes(confirmation).find(node => node.type?.name === 'ReportAction');
        const command = button(undo.type(undo.props));
        assert.equal(command.props.autoFocus, true);
        assert.match(command.props['aria-label'], /12\/09\/2026/u);
        command.props.onClick({ detail: 1 });
        await flush();
        assert.equal(view.confirmation(item, view.notices.at(-1)).props.children,
            'Riaperta come ' + label + '. Tolta la data del referto 15/10/2026.');
    });

test('a conflict remains on the sheet if the row leaves the waiting list', async () => {
    const view = fixture({ ok: false });
    const issues = new Map();
    const props = { onIssue: (id, message) => issues.set(id, message) };
    button(view.action(item, props)).props.onClick({ detail: 1 });
    await flush();
    assert.match(issues.get(item.id), /cambiata/u);
    button(view.action({ ...item, id: 'other' }, props)).props.onClick({ detail: 1 });
    await flush();
    assert.match(issues.get(item.id), /cambiata/u);
    button(view.action(next, props)).props.onClick({ detail: 1 });
    assert.equal(issues.get(item.id), '');
    await flush();
});

test('undo without an old date does not invent one', async () => {
    const view = fixture();
    button(view.action(next)).props.onClick({ detail: 1 });
    await flush();
    assert.equal(statusText(view.action({ ...item, version: 3 })), 'Riaperta come Prescritta.');
});
