import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as range from '../lib/observation-range.ts';
import * as terminology from '../lib/terminology.ts';
import * as quadro from '../lib/patient-quadro.ts';
import * as prefill from '../lib/observation-prefill.ts';
import { formatCountLabel } from '../lib/format-count.ts';
import { element, find, flatten, mountContract, text } from './settings/settings-presentation.test-support.ts';

const pass = (type: string) => (props: Record<string, unknown>) => element(type, props);

function call(handler: unknown, event: unknown) {
    assert.ok(typeof handler === 'function');
    handler(event);
}

function form(records: Array<Record<string, unknown>> = []) {
    const saved: Array<Record<string, unknown>> = [];
    const mounted = mountContract('components/observation-manager.tsx', 'default', {
        props: { records, observationsLoading: false, observationsError: null, refresh() {}, patientId: 'sintetico' },
        globals: { console, encodeURIComponent },
        imports: {
            '@/lib/observation-range': range, '@/lib/terminology': terminology, '@/lib/patient-quadro': quadro,
            '@/lib/observation-prefill': prefill, '@/lib/format-count': { formatCountLabel },
            '@/lib/db': { ApiConflictError: Error, db: { observations: { add: async (row: Record<string, unknown>) => { saved.push(row); } } } },
            '@/lib/live-query': { notifyDbChange() {} }, uuid: { v4: () => 'misura-sintetica' },
            '@/components/ui/button': { Button: pass('button') }, '@/components/choice-field': { ChoiceField: pass('select') },
            '@/components/ui/view-state': { ViewState: pass('p') }, '@/components/patient-sheet-menu': { PatientSheetMenu: () => null },
            '@/components/privacy-blur': { default: (props: Record<string, unknown>) => element('span', { ...props, 'data-privacy-blur': true }) }, '@/components/privacy-provider': { usePrivacyOptional: () => null },
            '@/components/kree8/collapsible-section': { CollapsibleSection: pass('section') },
            '@/components/ui/toast-provider': { useToast: () => ({ showToast() {} }) },
            '@/components/ui/confirm-dialog': { useConfirm: () => () => ({}) },
            '@/components/runtime-twin-design': { useRuntimeTwinPendingForm() {} },
        },
    });
    const input = (placeholder: string) => find(mounted.render(), node => node.type === 'input' && node.props.placeholder === placeholder);
    const type = (placeholder: string, value: string) => call(input(placeholder).props.onChange, { target: { value } });
    return {
        saved, input, render: mounted.render,
        async submit(value: string, refLow = '', refHigh = '') {
            type('Es. 120', value);
            type('Es. 70', refLow);
            type('Es. 110', refHigh);
            call(find(mounted.render(), node => node.type === 'form').props.onSubmit, { preventDefault() {} });
            await nextTurn();
        },
    };
}

test('an ambiguous value is asked back, not saved', async () => {
    for (const [typed, whole, decimal] of [['250.000', '250000', '250'], ['1.200', '1200', '1,2'], ['1.234', '1234', '1,234']] as const) {
        const view = form();
        await view.submit(typed);
        assert.deepEqual(view.saved, []);
        assert.equal(view.input('Es. 120').props['aria-invalid'], true);
        assert.match(text(view.render()), new RegExp(`«${typed}» \\s+ha due letture\\. Scrivi\\s+${whole} oppure ${decimal}\\s+\\.`, 'u'));
    }
});

test('the question about the value takes the typed bounds into account', async () => {
    const view = form();
    await view.submit('250,000', '150000', '400000');
    assert.deepEqual(view.saved, []);
    assert.equal(view.input('Es. 120').props['aria-invalid'], true);
    assert.match(text(view.render()), /«250,000» \s+ha due letture\. Scrivi\s+250000 oppure 250\s+\./u);
});

test('an ambiguous bound is asked back on its own field', async () => {
    for (const [low, high, wrong, right] of [['1.200', '', 'Es. 70', 'Es. 110'], ['', '1.200', 'Es. 110', 'Es. 70']] as const) {
        const view = form();
        await view.submit('850', low, high);
        assert.deepEqual(view.saved, []);
        assert.equal(view.input(wrong).props['aria-invalid'], true);
        assert.equal(view.input(right).props['aria-invalid'], undefined);
        assert.equal(view.input('Es. 120').props['aria-invalid'], undefined);
    }
});

test('Italian numbers with one meaning are saved with that meaning', async () => {
    for (const [typed, value] of [['36,5', 36.5], ['1.200,5', 1200.5], ['1.200.000', 1200000], ['250000', 250000], ['1,234', '1,234'], ['7.2', 7.2]] as const) {
        const view = form();
        await view.submit(typed, '0,270', '4,200');
        assert.deepEqual(view.saved.map(row => [row.value, row.refLow, row.refHigh]), [[value, '0.27', '4.2']], typed);
    }
});

test('a measure stored with a comma takes part in the variation', () => {
    const row = (id: string, value: string, day: number) => ({ id, value, patientId: 'sintetico', codeSystem: 'LOINC', code: '2339-0', display: 'Misura sintetica',
        unitSystem: 'UCUM', unitCode: 'mg/dL', observedAt: new Date(2026, 9, day) });
    for (const [latest, previous, variation] of [['7,2', '7', '+0,2'], ['7', '7,2', '-0,2']] as const) {
        const cells = flatten(form([row('b', latest, 2), row('a', previous, 1)]).render()).filter(node => node.type === 'td').map(node => text(node).replace(/\s+/gu, ''));
        assert.ok(cells.includes(variation), JSON.stringify(cells));
    }
});

test('three decimals typed with a comma keep their flag once stored', async () => {
    for (const [typed, low, high, expected] of [['1,875', '2', '3', 'basso'], ['2,345', '5', '40', 'basso'], ['11,5', '4,125', '10,125', 'alto']] as const) {
        const view = form();
        await view.submit(typed, low, high);
        const [row] = view.saved;
        assert.ok(row, typed);
        assert.deepEqual([row.refLow, row.refHigh], [low, high]);
        assert.equal(range.classifyObservationRange({ value: String(row.value), refLow: String(row.refLow), refHigh: String(row.refHigh) }), expected, typed);
    }
});

test('the chart draws a measure stored with a comma', () => {
    const row = (id: string, value: string, day: number) => ({ id, value, patientId: 'sintetico', codeSystem: 'LOINC', code: '2339-0', display: 'Misura sintetica',
        unitSystem: 'UCUM', unitCode: 'mg/dL', observedAt: new Date(2026, 9, day) });
    const view = form([row('c', '1,875', 3), row('b', '7,2', 2), row('a', '7', 1)]);
    call(find(view.render(), node => node.type === 'button' && 'data-disclosure-control' in node.props).props.onClick, undefined);
    const line = String(find(view.render(), node => node.type === 'polyline').props.points);
    assert.deepEqual(line.split(' ').map(point => Number(point.split(',')[1])), [2.5, 2, 16]);
});

test('a value whose reading changes the outcome stays in «Solo fuori intervallo» with its own label', () => {
    const row = { id: 'a', value: '4.853', refLow: '13', refHigh: '150', patientId: 'sintetico', codeSystem: 'LOINC', code: '2339-0', display: 'Misura sintetica',
        unitSystem: 'UCUM', unitCode: 'mg/dL', observedAt: new Date(2026, 9, 1) };
    const view = form([row]);
    const cells = () => flatten(view.render()).filter(node => node.type === 'td').map(node => text(node).replace(/\s+/gu, ' ').trim());
    assert.ok(cells().includes('4.853 mg/dL Numero da verificare'), JSON.stringify(cells()));
    const filter = find(view.render(), node => node.type === 'button' && text(node) === 'Solo fuori intervallo');
    call(filter.props.onClick, {});
    assert.equal(find(view.render(), node => node.type === 'button' && text(node) === 'Solo fuori intervallo').props['aria-pressed'], true);
    assert.deepEqual(cells().slice(1), ['4.853 mg/dL Numero da verificare', '01/10/2026', '–']);
});

test('the reading chosen by the physician survives storage and other bounds', async () => {
    for (const [typed, low, high, number, expected] of [['4,8530', '2000', '9000', 4.853, 'basso'], ['4.8530', '2000', '9000', 4.853, 'basso'], ['4853', '2000', '9000', 4853, null], ['-4,8530', '1', '9', -4.853, 'basso']] as const) {
        const view = form();
        await view.submit(typed, low, high);
        const [row] = view.saved;
        assert.ok(row, typed);
        const stored = { value: String(row.value), refLow: String(row.refLow), refHigh: String(row.refHigh) };
        assert.deepEqual([range.measuredNumber(stored), range.classifyObservationRange(stored)], [number, expected], typed);
        for (const bounds of [{}, { refLow: '700', refHigh: '6.000' }, { refLow: '4000', refHigh: '5000' }]) assert.equal(range.measuredNumber({ value: stored.value, ...bounds }), number, typed);
        const again = form();
        await again.submit(stored.value, low, high);
        assert.deepEqual(again.saved.map(saved => saved.value), [row.value], typed);
    }
});

test('the numbers in the question about two readings are covered in privacy mode', async () => {
    const view = form();
    await view.submit('4.853');
    const alert = find(view.render(), node => node.type === 'label' && /ha due letture/u.test(text(node)));
    const covered = flatten(alert).filter(node => node.props['data-privacy-blur']).map(node => text(node)).join(' ');
    assert.match(covered, /«4\.853».*4853 oppure 4,853/u);
});
