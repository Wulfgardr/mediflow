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
const alert = tree => nodes(tree).find(node => node.props.role === 'alert')?.props.children;

function fixture({ ok = true, items = [item] } = {}) {
    let cursor = 0;
    const calls = [], changes = [], state = [];
    const hooks = {
        useState(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
            return [state[index], value => { state[index] = value; }];
        },
        useMemo: compute => compute(), useRef: current => ({ current }), useEffect() {}, useId: () => 'form',
    };
    const db = { servicePrescriptions: { async update() { if (!ok) throw new Error('refused'); } } };
    function load(name) {
        const exports = {};
        const source = readFileSync(new URL(name, import.meta.url), 'utf8');
        const code = ts.transpileModule(source, { compilerOptions: {
            target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX,
        } }).outputText;
        vm.runInNewContext(code, {
            exports,
            require(path) {
                if (path === 'react') return hooks;
                if (path === 'react/jsx-runtime') return { jsx, jsxs: jsx };
                if (path === '@/lib/clinical-status-transitions') return transitions;
                if (path === './service-prescription-manager') return manager;
                return { default: {}, db, Button: 'Button', useConfirm() {}, useRuntimeTwinPendingForm() {}, tooltipProps() {},
                    writeFailureMessage: (_, fallback) => fallback, formatCountLabel() {}, catalogMatchStatusSignal() {},
                    notifyDbChange: table => changes.push(table) };
            },
            fetch: async (_, request) => {
                calls.push(JSON.parse(request.body));
                return { status: ok ? 200 : 409, ok, json: async () => ({ success: true }) };
            },
        });
        return exports;
    }
    const manager = load('../components/service-prescription-manager.tsx');
    return {
        calls, changes,
        action(row) { cursor = 0; return manager.ReportAction({ item: row }); },
        prescription() {
            cursor = 0;
            return manager.default({ patientId: 'p', register: { items, data: [{ ...item, id: 'rx' }] } });
        },
        group() {
            const rows = [item, { ...item, id: 'second', ordinal: 2 }];
            const loops = rows.map(row => ({ sourceRef: { id: row.id }, status: { elapsedDays: 20 }, label: row.serviceName }));
            return load('../components/attention-group.tsx').AttentionGroup({
                group: { prescribedAt: new Date(), loops }, items: new Map(rows.map(row => [row.id, row])),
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

test('an error belongs only to the original version and a dated wait stays actionable', async () => {
    const view = fixture({ ok: false });
    button(view.action(item)).props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.action(item)), /cambiata/u);
    assert.equal(alert(view.action(next)), undefined);
    assert.ok(button(view.action({ ...item, reportReceivedAt: new Date() })));
});

for (const ok of [true, false]) test('whole cancellation explains retained items or refusal and reloads ' + ok, async () => {
    const view = fixture({ ok, items: [{ ...item, status: 'performed' }] });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick();
    await flush();
    assert.match(alert(view.prescription()), ok ? /eseguit/i : /non confermat/i);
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
