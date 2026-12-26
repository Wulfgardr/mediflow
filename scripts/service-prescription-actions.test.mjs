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

function fixture({ ok = true, status = ok ? 200 : 409, retained = 1, items = [item], parent = 'booked', retainedIds = items.slice(0, retained).map(row => row.id), reopenedAs = 'prescribed', answers = [] } = {}) {
    let cursor = 0;
    const calls = [], changes = [], state = [], inserted = [], refreshed = [], notices = [];
    const hooks = {
        useState(initial) {
            const index = cursor++;
            if (!(index in state)) state[index] = typeof initial === 'function' ? initial() : initial;
            return [state[index], value => { state[index] = typeof value === 'function' ? value(state[index]) : value; }];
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
                if (path === '@/components/privacy-blur') return { default: 'span' };
                if (path === '@/components/privacy-provider') return { usePrivacyOptional: () => ({ isPrivacyMode: false }) };
                if (path === './service-prescription-manager') return manager;
                return { default: {}, db, Button: 'Button', useConfirm() {}, useRuntimeTwinPendingForm() {}, tooltipProps() {},
                    writeFailureMessage: (_, fallback) => fallback, formatCountLabel() {}, catalogMatchStatusSignal() {},
                    notifyDbChange: table => changes.push(table) };
            },
            fetch: async (url, request) => {
                calls.push({ url, method: request.method, ...JSON.parse(request.body) });
                const [answerStatus, answer] = answers.shift() ?? [status, { success: true, retained, retainedIds, reopenedAs }];
                return { status: answerStatus, ok: answerStatus === 200, json: async () => answer };
            },
        });
        return exports;
    }
    const manager = load('../components/service-prescription-manager.tsx');
    return {
        calls, changes, inserted, refreshed, notices, drafts: manager.parseItemDrafts,
        register() { return load('../lib/hooks/use-patient-registers.ts').useServiceRegister('p'); },
        action(row, props = {}) { cursor = 0; return manager.ReportAction({ item: row, ...props }); },
        confirmation(row, notice) { return manager.ReportConfirmation({ item: row, notice, onNotice: value => notices.push(value) }); },
        sheet(rows = items, register = {}) {
            cursor = 60;
            return manager.useReportFeedback(new Map(rows.map(row => [row.id, row])), register);
        },
        prescription(props = {}) {
            cursor = 0;
            return manager.default({ patientId: 'p', register: { items, data: [{ ...item, status: parent, id: 'rx' }] }, ...props });
        },
        group(prescribedAt = new Date(2026, 9, 15), skip = 0, props = {}) {
            const rows = [item, { ...item, id: 'second', ordinal: 2 }];
            const loops = rows.slice(skip).map(row => ({ sourceRef: { id: row.id }, status: { elapsedDays: 20 }, label: row.serviceName }));
            return load('../components/attention-group.tsx').AttentionGroup({
                ...props, onInsertResult: loop => inserted.push(loop.sourceRef.id), group: { prescriptionId: 'rx', prescribedAt, loops }, items: new Map(rows.map(row => [row.id, row])),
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
    assert.match(alert(view.action({ ...item, version: 2 })), /cambiata/u);
    assert.equal(alert(view.action(next)), undefined);
    assert.equal(alert(view.action({ ...item, version: 3 })), undefined);
    assert.equal(alert(view.action({ ...next, status: 'cancelled' })), undefined);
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
    if (ok) assert.match(statusText(view.prescription()), /Esame.*eseguit/i);
    else assert.match(alert(view.prescription()), /cambiata altrove/i);
    assert.ok(view.changes.includes('service_prescriptions'));
    assert.ok(view.changes.includes('service_prescription_items'));
});

test('same-name exams retain text and distinct accessible commands', () => {
    const view = fixture();
    const rows = nodes(view.group());
    const insert = rows.filter(node => node.props.children === 'Inserisci risultato');
    assert.equal(insert.length, 2);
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

test('saving follows the visible label and undo never gets autofocus', async () => {
    const view = fixture();
    button(view.action(item)).props.onClick({ detail: 1 });
    const saving = button(view.action(item));
    assert.equal(saving.props.children, 'Salvataggio…');
    assert.ok(saving.props['aria-label'].startsWith(saving.props.children));
    await flush();
    assert.ok(!button(view.action(next)).props.autoFocus);
    const focus = nodes(view.action(next)).find(node => node.props.tabIndex === -1);
    assert.equal(focus.type, 'span');
    assert.ok(!button(view.action({ ...next, version: 3 })).props.autoFocus);
});

test('a second row opens its own result and both actions distinguish prescriptions by date', () => {
    const view = fixture();
    for (const year of [2025, 2026]) {
        const rows = nodes(view.group(new Date(year, 9, 15)));
        const inserts = rows.filter(node => node.props.children === 'Inserisci risultato');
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
        assert.ok(!command.props.autoFocus);
        const text = nodes(confirmation).find(node => node.props.tabIndex === -1);
        assert.equal(text.type, 'span');
        const later = view.confirmation({ ...row, version: 7 }, { id: row.id });
        assert.equal(nodes(later).find(node => node.props.tabIndex === -1).props.ref, text.props.ref);
        let focused = 0;
        text.props.ref({ focus: () => focused++ });
        assert.equal(focused, 1);
        assert.match(command.props['aria-label'], /12\/09\/2026/u);
        command.props.onClick({ detail: 1 });
        await flush();
        assert.equal(view.confirmation(item, view.notices.at(-1)).props.children,
            'Riaperta come ' + label + '. Tolta la data del referto 15/10/2026.');
    });

test('a conflict remains on the sheet if the row leaves the waiting list', async () => {
    const view = fixture({ ok: false });
    const issues = new Map();
    const props = { onIssue: (id, issue) => issues.set(id, issue.error), clearIssue: id => issues.set(id, '') };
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
    assert.equal(statusText(view.action({ ...item, version: 3 })).props.children, 'Riaperta come Prescritta.');
});

const past = (status, reportReceivedAt = null) => ({ status, reportReceivedAt });
const uncertain = alternatives => [409, { code: 'report_reopen_uncertain', error: 'x', alternatives }];
const radios = tree => nodes(tree).filter(node => node.type === 'label').map(({ props: { children: [input, text] } }) => ({ ...input.props, text: text.props.children }));

test('dopo un ripristino la domanda non sceglie da sola e riporta la versione scelta', async () => {
    const [performed, booked] = [past('performed', '2026-03-02T09:00:00.000Z'), past('booked')];
    const view = fixture({ answers: [uncertain([performed, booked]), uncertain([booked, performed]), [200, { success: true, reopenedAs: 'performed', reportReceivedAt: performed.reportReceivedAt }]] });
    const row = { ...next, reportReceivedAt: new Date(2026, 9, 15) };
    const press = async () => { button(view.action(row)).props.onClick({ detail: 1 }); await flush(); };
    await press();
    assert.equal(alert(view.action(row)), undefined);
    const question = nodes(view.action(row)).find(node => node.type === 'legend');
    assert.equal(question.props.children, 'Dopo un ripristino ci sono più versioni di questa voce. Com’era prima del referto?');
    assert.equal(question.props.tabIndex, -1);
    assert.deepEqual(radios(view.action(row)).map(({ text, checked }) => [text, checked]), [['Eseguita, data del referto 02/03/2026', false], ['Prenotata', false]]);
    assert.equal(button(view.action(row)).props.disabled, true);
    assert.equal(button(view.action(row)).props.children, 'Riapri');
    radios(view.action(row))[1].onChange();
    assert.deepEqual(radios(view.action(row)).map(({ checked }) => checked), [false, true]);
    assert.equal(button(view.action(row)).props.disabled, false);
    await press();
    assert.deepEqual(radios(view.action(row)).map(({ checked }) => checked), [false, false]);
    assert.equal(button(view.action(row)).props.disabled, true);
    radios(view.action(row))[1].onChange();
    await press();
    assert.deepEqual(view.calls.map(call => call.reopenAs), [undefined, booked, performed]);
    assert.deepEqual(radios(view.action(row)), []);
    assert.equal(statusText(view.action({ ...item, version: 3 })).props.children, 'Riaperta come Eseguita. Data del referto: 02/03/2026.');
});

test('la domanda vale solo per la versione letta e distingue due date dello stesso giorno', async () => {
    const view = fixture({ answers: [uncertain([past('booked', '2026-03-02T09:00:00.000Z'), past('booked', '2026-03-02T10:30:00.000Z')])] });
    button(view.action(next)).props.onClick({ detail: 1 });
    await flush();
    const labels = radios(view.action(next)).map(({ text }) => text);
    assert.equal(new Set(labels).size, 2);
    for (const label of labels) assert.match(label, /^Prenotata, data del referto 02\/03\/2026, \d\d:\d\d:00$/u);
    for (const other of [{ ...next, version: 3 }, { ...next, id: 'other' }, { ...item, version: 2 }]) {
        assert.deepEqual(radios(view.action(other)), []);
        assert.equal(button(view.action(other)).props.disabled, false);
    }
});

test('la riapertura dice la data solo quando cambia', async () => {
    const at = '2026-10-15T09:00:00.000Z';
    for (const [shown, restored, notice] of [[at, at, ''], [at, '2026-03-02T09:00:00.000Z', ' Data del referto: 02/03/2026.'], [at, undefined, ' Tolta la data del referto 15/10/2026.'], [undefined, at, ' Data del referto: 15/10/2026.']]) {
        const view = fixture({ answers: [[200, { success: true, reopenedAs: 'booked', reportReceivedAt: restored }]] });
        button(view.action({ ...next, reportReceivedAt: shown && new Date(shown) })).props.onClick({ detail: 1 });
        await flush();
        assert.equal(statusText(view.action({ ...item, version: 3 })).props.children, 'Riaperta come Prenotata.' + notice);
    }
});

const reportButton = tree => nodes(tree).find(node => node.type?.name === 'ReportAction');
const renderReport = tree => {
    const command = reportButton(tree);
    return button(command.type(command.props));
};

test('la posizione nella ricetta rimane la stessa dopo il primo referto', async () => {
    const view = fixture();
    const group = view.group(undefined, 1, { onNotice: value => view.notices.push(value) });
    assert.match(nodes(group).find(node => node.props.children === 'Inserisci risultato').props['aria-label'], /voce 2/);
    const command = renderReport(group);
    assert.match(command.props['aria-label'], /voce 2/);
    command.props.onClick({ detail: 0 });
    await flush();
    const notice = view.notices.at(-1);
    assert.match(renderReport(view.confirmation({ ...next, id: 'second' }, notice)).props['aria-label'], /voce 2/);
});

test('il conflitto in Da rivedere sparisce al gesto dalla ricetta e allo stato richiesto', async () => {
    const view = fixture({ ok: false });
    renderReport(view.group(undefined, 0, view.sheet().feedback)).props.onClick({ detail: 1 });
    await flush();
    const sheet = view.sheet([{ ...item, version: 3 }]);
    assert.ok(alert(sheet.content));
    assert.match(JSON.stringify(alert(sheet.content)), /cambiata/);
    const list = view.prescription({ clearIssue: sheet.feedback.clearIssue });
    renderReport(list).props.onClick({ detail: 1 });
    assert.equal(alert(view.sheet().content), undefined);
    await flush();
});

test('la conferma vecchia sparisce subito al gesto successivo dalla ricetta', async () => {
    const view = fixture();
    view.sheet().feedback.onNotice({ id: item.id, message: 'Riaperta come Prenotata.' });
    const sheet = view.sheet();
    assert.match(JSON.stringify(sheet.content), /Riaperta/);
    renderReport(view.prescription({ clearIssue: sheet.feedback.clearIssue })).props.onClick({ detail: 1 });
    assert.doesNotMatch(JSON.stringify(view.sheet().content), /Riaperta/);
    await flush();
});

test('Da rivedere mostra Riprova anche senza righe dopo una lettura fallita', () => {
    const view = fixture();
    const sheet = view.sheet([], view.register());
    assert.ok(sheet.active);
    const retry = nodes(sheet.content).find(node => node.props.children === 'Riprova');
    assert.ok(retry);
    retry.props.onClick();
    assert.equal(view.refreshed.length, 2);
});

test('la scheda collega avvisi e cancellazione al registro', () => {
    const page = readFileSync(new URL('../app/patients/[id]/modules/page.tsx', import.meta.url), 'utf8');
    assert.match(page, /\{reports\.content\}/);
    assert.match(page, /<ServicePrescriptionManager[^>]*clearIssue=\{reports\.feedback\.clearIssue\}/);
    assert.match(page, /<AttentionGroup[^>]*\{\.\.\.reports\.feedback\}/);
});

test('annullo parziale indica la voce mantenuta dal server e il motivo', async () => {
    const view = fixture({ items: [item, { ...item, id: 'other', serviceName: 'Esame B' }], retainedIds: ['other'] });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick({ detail: 1 });
    await flush();
    assert.match(statusText(view.prescription()), /Esame B.*risultato.*resta/);
});

for (const retained of [-1, 0.5, 2, '1']) test('rifiuta conteggio incongruente ' + retained, async () => {
    const view = fixture({ retained });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.prescription()), /non confermata/);
    assert.equal(statusText(view.prescription()), '');
});

test('ignora il doppio clic su Segna eseguita nel menu della ricetta prescritta', async () => {
    const view = fixture({ parent: 'prescribed' });
    const command = nodes(view.prescription()).find(node => node.props.children === 'Segna eseguita');
    for (const detail of [1, 2]) command.props.onClick({ detail });
    await flush();
    assert.deepEqual(view.calls.map(call => call.status), ['performed']);
});

for (const status of ['report_received', 'cancelled']) test('un conflitto ormai risolto non ricompare, stato ' + status, async () => {
    const view = fixture({ ok: false });
    renderReport(view.group(undefined, 0, view.sheet().feedback)).props.onClick({ detail: 1 });
    await flush();
    assert.match(JSON.stringify(alert(view.sheet().content)), /cambiata/);
    assert.equal(alert(view.sheet([{ ...next, status }]).content), undefined);
    assert.equal(alert(view.sheet([{ ...item, version: 3 }]).content), undefined);
});

test('una riapertura non confermata resta visibile fino alla riapertura riletta', async () => {
    const view = fixture({ ok: false });
    button(view.action(next)).props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.action({ ...next, version: 3 })), /cambiata/);
    assert.equal(alert(view.action({ ...item, version: 4 })), undefined);
});

test('una conferma della lista decade al nuovo gesto sulla stessa voce da Da rivedere', async () => {
    const view = fixture();
    button(view.action(next)).props.onClick({ detail: 1 });
    await flush();
    assert.match(statusText(view.action({ ...item, version: 3 })).props.children, /Riaperta/);
    assert.ok(!statusText(view.action({ ...next, version: 4 })));
});

for (const retainedIds of [['other'], ['first', 'first'], null]) test('conteggio valido ma voci non riconosciute ' + JSON.stringify(retainedIds), async () => {
    const view = fixture({ retained: 1, retainedIds });
    nodes(view.prescription()).find(node => node.props.children === 'Annulla prestazione').props.onClick({ detail: 1 });
    await flush();
    assert.match(alert(view.prescription()), /non confermata/);
    assert.equal(statusText(view.prescription()), '');
});

test('an analyte that starts with a number keeps its whole name', () => {
    const drafts = text => JSON.parse(JSON.stringify(fixture().drafts(text, '')));
    assert.deepEqual(drafts('25-OH vitamina D\n17-OH progesterone; 5-HIAA urinario\n1.25-OH vitamina D\n1,25-OH vitamina D'), [
        { serviceName: '25-OH vitamina D' }, { serviceName: '17-OH progesterone' }, { serviceName: '5-HIAA urinario' },
        { serviceName: '1.25-OH vitamina D' }, { serviceName: '1,25-OH vitamina D' },
    ]);
    assert.deepEqual(drafts('90.44.1 Emocromo completo\nRX-TORACE Radiografia torace\nVisita cardiologica'), [
        { serviceCode: '90.44.1', serviceName: 'Emocromo completo' }, { serviceCode: 'RX-TORACE', serviceName: 'Radiografia torace' }, { serviceName: 'Visita cardiologica' },
    ]);
});
