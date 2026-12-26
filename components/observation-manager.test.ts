import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { setImmediate as nextTurn } from 'node:timers/promises';
import * as range from '../lib/observation-range.ts';
import * as terminology from '../lib/terminology.ts';
import * as quadro from '../lib/patient-quadro.ts';
import * as prefill from '../lib/observation-prefill.ts';
import { formatCountLabel } from '../lib/format-count.ts';
import { element, find, flatten, mountContract, text } from './settings/settings-presentation.test-support.ts';

let trend: typeof import('./measure-trend');
test.before(async () => {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { shortCircuit: true, format: 'commonjs', source: 'module.exports = {}' } : next(url, context) });
    trend = await import('./measure-trend');
    css.deregister();
});

const pass = (type: string) => (props: Record<string, unknown>) => element(type, props);

function call(handler: unknown, event: unknown) {
    assert.ok(typeof handler === 'function');
    handler(event);
}

function form(records: Array<Record<string, unknown>> = []) {
    const saved: Array<Record<string, unknown>> = [];
    const props: Record<string, unknown> = { records, observationsLoading: false, observationsError: null, refresh() {}, patientId: 'sintetico' };
    const mounted = mountContract('components/observation-manager.tsx', 'default', {
        props,
        globals: { console, encodeURIComponent },
        imports: {
            '@/lib/observation-range': range, '@/components/measure-trend': trend, '@/lib/terminology': terminology, '@/lib/patient-quadro': quadro,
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
        saved, input, props, render: mounted.render,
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

const glucose = (id: string, value: string, observedAt: Date) => ({ id, value, patientId: 'sintetico', codeSystem: 'LOINC' as const, code: '2339-0', display: 'Misura sintetica',
    unitSystem: 'UCUM' as const, unitCode: 'mg/dL', observedAt, createdAt: observedAt });
const openHistory = (view: ReturnType<typeof form>) => call(find(view.render(), node => node.type === 'button' && 'data-disclosure-control' in node.props).props.onClick, undefined);
const lines = (view: ReturnType<typeof form>) => flatten(view.render()).filter(node => node.type === 'polyline')
    .map(node => String(node.props.points).split(' ').map(point => point.split(',').map(Number)));

test('the chart draws a measure stored with a comma', () => {
    const view = form([glucose('c', '1,875', new Date(2026, 9, 3)), glucose('b', '7,2', new Date(2026, 9, 2)), glucose('a', '7', new Date(2026, 9, 1))]);
    openHistory(view);
    const [line, ...others] = lines(view);
    assert.deepEqual(others, []);
    const [first, second, third] = line!.map(([, y]) => y!);
    assert.ok(second! < first! && first! < third!, JSON.stringify(line));
});

test('the chart spaces measures by date and matches the summary', () => {
    const records = [glucose('c', '9', new Date(2026, 11, 1)), glucose('b', '8', new Date(2026, 0, 2)), glucose('a', '7', new Date(2026, 0, 1))];
    const view = form(records);
    openHistory(view);
    const [first, second, third] = lines(view)[0]!.map(([x]) => x!);
    assert.ok((second! - first!) * 100 < third! - first!, JSON.stringify([first, second, third]));
    const drawn = find(view.render(), node => node.type === 'svg' && 'viewBox' in node.props);
    const summary = trend.MeasureTrend({ series: trend.measureSeries(records, 'c'), critical: false, width: Number(drawn.props.width), height: Number(drawn.props.height) });
    assert.equal(find(drawn, node => node.type === 'polyline').props.points, find(summary, node => node.type === 'polyline').props.points);
});

test('the chart breaks where a measure has two readings and keeps isolated measures visible', () => {
    const day = (value: string, index: number) => glucose(String(index), value, new Date(2026, 9, index + 1));
    const marks = (view: ReturnType<typeof form>) => String(find(view.render(), node => node.type === 'path').props.d).match(/M/gu)?.length;
    for (const [values, segments, points] of [
        [['7', '8', '4.853', '9'], [2], 3],
        [['7', '8', '9', '4.853'], [3], 3],
        [['7', '8', '4.853', '9', '6'], [2, 2], 4],
    ] as const) {
        const view = form(values.map(day).reverse());
        openHistory(view);
        assert.deepEqual(lines(view).map(line => line.length), segments);
        assert.equal(marks(view), points);
    }
});

test('a single measure leaves no empty chart', () => {
    const view = form([glucose('a', '7', new Date(2026, 9, 1))]);
    openHistory(view);
    assert.equal(flatten(view.render()).some(node => node.props.className === 'fixture-trend'), false);
});

test('a new reading keeps filters, table and open history', () => {
    const view = form([glucose('b', '8', new Date(2026, 9, 2)), glucose('a', '7', new Date(2026, 9, 1))]);
    openHistory(view);
    const cells = () => flatten(view.render()).filter(node => node.type === 'td').map(node => text(node));
    const status = () => flatten(view.render()).filter(node => node.props.role === 'status' || node.props.state === 'loading').map(node => text(node) || node.props.title);
    const before = cells();
    view.props.observationsLoading = true;
    assert.deepEqual(cells(), before);
    assert.ok(find(view.render(), node => node.type === 'button' && text(node) === 'Per data'));
    assert.ok(find(view.render(), node => node.type === 'div' && node.props['aria-busy'] === true));
    assert.deepEqual(status(), ['Lettura delle misure in corso…']);
    view.props.observationsError = new Error('sintetico');
    assert.deepEqual(cells(), []);
});

test('a reading in progress never shows an empty list or another patient', () => {
    for (const records of [undefined, [], [{ ...glucose('a', '7', new Date(2026, 9, 1)), patientId: 'altro' }]]) {
        const view = form();
        Object.assign(view.props, { records, observationsLoading: true });
        const tree = view.render();
        assert.equal(flatten(tree).filter(node => node.type === 'p' && node.props.state === 'loading').length, 1);
        assert.equal(flatten(tree).some(node => node.type === 'td' || node.props.state === 'empty'), false);
        assert.equal(find(tree, node => node.type === 'section' && node.props.id === 'parametri').props.count, undefined);
    }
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
