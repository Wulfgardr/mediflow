import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { formatCountLabel } from '../lib/format-count.ts';
import * as prefill from '../lib/observation-prefill.ts';
import * as range from '../lib/observation-range.ts';
import * as quadro from '../lib/patient-quadro.ts';
import * as terminology from '../lib/terminology.ts';
import { element, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

let trend: typeof import('./measure-trend');
test.before(async () => {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { shortCircuit: true, format: 'commonjs', source: 'module.exports = {}' } : next(url, context) });
    trend = await import('./measure-trend');
    css.deregister();
});

class Refused extends Error {}
type Reply = 'received' | 'lost' | 'refused';
const GLUCOSE = '2339-0', WEIGHT = '29463-7', HEMOGLOBIN = '718-7';
const AGAIN = 'Registra nuova misura', EMPTY = 'Svuota il modulo', ANOTHER = 'Usa i dati per una nuova misura', SUBMIT = 'Registra parametro';
const service = (id: string, code: string, unitCode: string): prefill.ObservationPrefill => ({ requestId: id, codeSystem: 'LOINC', code, unitCode,
    servicePrescriptionItemId: id, servicePrescriptionItem: { id, serviceName: `Synthetic ${id}`, prescriptionDate: '2026-04-01' } });
const pass = (type: string) => (props: Record<string, unknown>) => element(type, props);

function usable(tree: unknown, blocked = false): TestNode[] {
    if (Array.isArray(tree)) return tree.flatMap(child => usable(child, blocked));
    return flatten(tree).slice(0, 1).flatMap(node => {
        const closed = blocked || node.props.hidden === true || node.props.disabled === true;
        return [...closed ? [] : [node], ...usable(node.props.children, closed)];
    });
}

function call(handler: unknown, event: unknown): unknown {
    assert.ok(typeof handler === 'function');
    return handler(event);
}

function sheet() {
    const sent: Array<Record<string, unknown>> = [], replies: Array<(reply: Reply) => void> = [];
    const props: Record<string, unknown> = { patientId: 'synthetic', observationsLoading: false, observationsError: null, refresh() {},
        records: [{ id: 'earlier', patientId: 'synthetic', codeSystem: 'LOINC', code: WEIGHT, display: 'Synthetic weight', unitSystem: 'UCUM', unitCode: 'kg', value: '70', observedAt: new Date(2026, 3, 1) }] };
    const mounted = mountContract('components/observation-manager.tsx', 'default', {
        props, globals: { console: { error() {} }, encodeURIComponent, Error },
        imports: {
            '@/lib/observation-range': range, '@/components/measure-trend': trend, '@/lib/terminology': terminology, '@/lib/patient-quadro': quadro,
            '@/lib/observation-prefill': prefill, '@/lib/format-count': { formatCountLabel }, '@/lib/live-query': { notifyDbChange() {} },
            uuid: { v4: () => `measure-${sent.length + 1}` },
            '@/lib/db': { ApiConflictError: class extends Error {}, ObservationRefusedError: Refused, db: { observations: { add: (row: Record<string, unknown>) => {
                sent.push(row);
                return new Promise<void>((resolve, reject) => { replies.push(reply => {
                    if (reply === 'received') resolve();
                    else reject(reply === 'refused' ? new Refused() : new TypeError('Failed to fetch'));
                }); });
            } } } },
            '@/components/ui/button': { Button: pass('button') }, '@/components/choice-field': { ChoiceField: pass('select') },
            '@/components/ui/view-state': { ViewState: pass('p') }, '@/components/patient-sheet-menu': { PatientSheetMenu: () => null },
            '@/components/privacy-blur': { default: pass('span') }, '@/components/privacy-provider': { usePrivacyOptional: () => null },
            '@/components/kree8/collapsible-section': { CollapsibleSection: (section: Record<string, unknown>) => element('section', { children: [section.headerAction, section.children] }) },
            '@/components/ui/toast-provider': { useToast: () => ({ showToast() {} }) }, '@/components/ui/confirm-dialog': { useConfirm: () => () => ({}) },
            '@/components/runtime-twin-design': { useRuntimeTwinPendingForm() {} },
        },
    });
    const effects = () => { mounted.render(); for (const effect of [...mounted.effects]) effect(); };
    const named = (name: string) => (node: TestNode) => node.type === 'button' ? text(node).trim() === name
        : ['input', 'select', 'textarea'].includes(String(node.type)) && [node.props.placeholder, node.props.label, node.props.type].includes(name);
    const act = (name: string, event: unknown = {}) => {
        const control = usable(mounted.render()).find(named(name));
        if (!control) return false;
        call(control.type === 'button' ? control.props.onClick : control.props.onChange, event);
        return true;
    };
    const shown = (name: string) => flatten(mounted.render()).find(named(name))?.props.value;
    effects();
    return {
        sent, effects, act,
        type: (name: string, value: string) => act(name, { target: { value } }),
        request(next: prefill.ObservationPrefill) { props.prefill = next; effects(); },
        submit() {
            const tree = mounted.render();
            assert.ok(usable(tree).some(named(SUBMIT)), SUBMIT);
            call(flatten(tree).find(node => node.type === 'form')?.props.onSubmit, { preventDefault() {} });
        },
        async reply(reply: Reply) { replies.at(-1)?.(reply); await nextTurn(); },
        form: () => [shown('Parametro'), shown('Unità'), shown('Es. 120'), /Synthetic service-\d/u.exec(text(mounted.render()))?.[0]],
        unverified: () => text(mounted.render()).includes('Salvataggio da verificare'),
    };
}

const content = (row: Record<string, unknown>) => ({ ...row, createdAt: undefined });
const ORIGINAL = [GLUCOSE, 'mg/dL', '95', 'Synthetic service-1'];
const NEXT = [HEMOGLOBIN, 'g/dL', '', 'Synthetic service-2'];

function started() {
    const view = sheet();
    view.request(service('service-1', GLUCOSE, 'mg/dL'));
    view.type('Es. 120', '95');
    assert.deepEqual(view.form(), ORIGINAL);
    view.submit();
    return view;
}

const gestures: Array<[string, (view: ReturnType<typeof sheet>) => unknown]> = [
    ['another service', view => view.request(service('service-2', HEMOGLOBIN, 'g/dL'))],
    ['existing group', view => view.act(AGAIN)],
    ['unlink', view => view.act('Rimuovi collegamento')],
    ...([['Parametro', WEIGHT], ['Unità', 'kg'], ['Es. 120', '59'], ['Es. 70', '60'], ['Es. 110', '110'], ['datetime-local', '2026-05-02T09:30'],
        ['Contesto della misura, paziente a riposo, ecc.', 'Synthetic note']] as const)
        .map(([name, value]): [string, (view: ReturnType<typeof sheet>) => unknown] => [name, view => view.type(name, value)]),
    ['close and reopen', view => { view.act('Annulla'); view.act('Nuova misura'); }],
];

for (const [name, gesture] of gestures) {
    test(`${name}: an unanswered measure is shown and sent again as it was`, async () => {
        for (const moment of ['while saving', 'after the lost reply'] as const) {
            const view = started();
            if (moment === 'while saving') gesture(view);
            await view.reply('lost');
            if (moment === 'after the lost reply') gesture(view);
            assert.deepEqual([view.form(), view.unverified(), view.sent.length], [ORIGINAL, true, 1], moment);
            view.submit();
            assert.deepEqual(view.sent.map(content), [content(view.sent[0]!), content(view.sent[0]!)], moment);
        }
    });
}

test('a service requested meanwhile opens once the measure is settled', async () => {
    for (const settle of ['receipt', 'receipt of the second request', EMPTY] as const) {
        const view = started();
        if (settle !== 'receipt') await view.reply('lost');
        view.request(service('service-2', HEMOGLOBIN, 'g/dL'));
        if (settle === EMPTY) assert.ok(view.act(EMPTY));
        else {
            if (settle !== 'receipt') view.submit();
            await view.reply('received');
        }
        assert.deepEqual([view.form(), view.unverified()], [NEXT, false], settle);
        view.type('Es. 120', '13');
        view.submit();
        const last = view.sent.at(-1)!;
        assert.deepEqual([last.code, last.unitCode, last.servicePrescriptionItemId], [HEMOGLOBIN, 'g/dL', 'service-2'], settle);
        assert.notEqual(last.id, view.sent[0]!.id, settle);
        await view.reply('received');
        assert.deepEqual(view.form(), [HEMOGLOBIN, 'g/dL', '', undefined], settle);
    }
});

test('a refusal or the choice of a new measure keeps the original data, under a new id', async () => {
    for (const reply of ['refused', 'lost'] as const) {
        const view = started();
        view.request(service('service-2', HEMOGLOBIN, 'g/dL'));
        await view.reply(reply);
        if (reply === 'lost') assert.ok(view.act(ANOTHER));
        view.effects();
        assert.deepEqual([view.form(), view.unverified()], [ORIGINAL, false], reply);
        assert.ok(view.type('Es. 120', '59'), reply);
        view.submit();
        assert.deepEqual(content(view.sent[1]!), { ...content(view.sent[0]!), id: 'measure-2', value: 59 }, reply);
        await view.reply('received');
        assert.deepEqual(view.form(), NEXT, reply);
    }
});

test('a refused second request leaves the first one unverified and unchanged', async () => {
    const view = started();
    await view.reply('lost');
    view.submit();
    await view.reply('refused');
    for (const [, gesture] of gestures) gesture(view);
    assert.deepEqual([view.form(), view.unverified()], [ORIGINAL, true]);
});

test('a service already used is not linked again when the form unlocks', async () => {
    const view = started();
    await view.reply('received');
    view.effects();
    assert.deepEqual(view.form(), [GLUCOSE, 'mg/dL', '', undefined]);
});

test('ordinary measures stay free', async () => {
    const view = started();
    await view.reply('received');
    view.type('Es. 120', '71');
    assert.ok(view.act(AGAIN));
    assert.deepEqual(view.form(), [WEIGHT, 'kg', '71', undefined]);
    view.request(service('service-2', HEMOGLOBIN, 'g/dL'));
    assert.deepEqual(view.form(), [HEMOGLOBIN, 'g/dL', '71', 'Synthetic service-2']);
    assert.ok(view.act('Rimuovi collegamento'));
    assert.equal(view.form()[3], undefined);
});

test('the latest choice replaces a service that was waiting', async () => {
    const view = started();
    view.request(service('service-2', HEMOGLOBIN, 'g/dL'));
    await view.reply('refused');
    assert.ok(view.act(AGAIN));
    view.submit();
    await view.reply('received');
    assert.deepEqual(view.form(), [WEIGHT, 'kg', '', undefined]);
});
