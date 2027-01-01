import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import * as range from '../lib/observation-range.ts';
import * as terminology from '../lib/terminology.ts';
import * as quadro from '../lib/patient-quadro.ts';
import * as prefill from '../lib/observation-prefill.ts';
import { formatCountLabel } from '../lib/format-count.ts';
import { element, find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

let trend: typeof import('./measure-trend');
test.before(async () => {
    const css = registerHooks({ load: (url, context, next) => url.endsWith('.module.css') ? { shortCircuit: true, format: 'commonjs', source: 'module.exports = {}' } : next(url, context) });
    trend = await import('./measure-trend');
    css.deregister();
});

const pass = (type: string) => (props: Record<string, unknown>) => element(type, props);
const words = (node: unknown) => text(node).replace(/\s+/gu, ' ').trim();
const UNDATED = 'senza data valida';

const row = (id: string, value: string, observedAt: Date | null, fields: Record<string, unknown> = {}) => ({ id, value, observedAt, patientId: 'sintetico', codeSystem: 'LOINC',
    code: '2339-0', display: 'Misura sintetica', unitSystem: 'UCUM', unitCode: 'mg/dL', refLow: '4', refHigh: '10', version: 1, ...fields });

function sheet(records: Array<Record<string, unknown>>) {
    const mounted = mountContract('components/observation-manager.tsx', 'default', {
        props: { records, observationsLoading: false, observationsError: null, refresh() {}, patientId: 'sintetico' },
        globals: { encodeURIComponent },
        imports: {
            '@/lib/observation-range': range, '@/components/measure-trend': trend, '@/lib/terminology': terminology, '@/lib/patient-quadro': quadro,
            '@/lib/observation-prefill': prefill, '@/lib/format-count': { formatCountLabel }, '@/lib/db': { db: {} }, '@/lib/live-query': {}, uuid: {},
            '@/components/ui/button': { Button: pass('button') }, '@/components/choice-field': { ChoiceField: pass('select') },
            '@/components/ui/view-state': { ViewState: pass('p') }, '@/components/patient-sheet-menu': { PatientSheetMenu: (props: Record<string, unknown>) => element('menu', { 'aria-label': props.label }) },
            '@/components/privacy-blur': { default: pass('span') }, '@/components/privacy-provider': { usePrivacyOptional: () => null },
            '@/components/kree8/collapsible-section': { CollapsibleSection: pass('section') },
            '@/components/ui/toast-provider': { useToast: () => ({}) }, '@/components/ui/confirm-dialog': { useConfirm: () => () => ({}) },
            '@/components/runtime-twin-design': { useRuntimeTwinPendingForm() {} },
        },
    });
    const press = (matches: (node: TestNode) => boolean) => {
        const { onClick } = find(mounted.render(), node => node.type === 'button' && matches(node)).props;
        assert.ok(typeof onClick === 'function');
        onClick({});
    };
    const lines = (tree: unknown) => flatten(tree).filter(node => node.type === 'tr').map(line => flatten(line).filter(node => node.type === 'td').map(words)).filter(cells => cells.length);
    return {
        summary: () => lines(mounted.render()),
        view(label: string) { press(node => words(node) === label); return mounted.render(); },
        lines,
        history() {
            press(node => 'data-disclosure-control' in node.props);
            return find(mounted.render(), node => node.type === 'aside');
        },
    };
}

for (const [kind, missing] of [['null', null], ['an invalid date', new Date(NaN)]] as const) {
    const records = () => [row('undated', '20', missing), row('old', '7', new Date(2026, 3, 10, 8)), row('epoch', '6', new Date(0)), row('new', '11', new Date(2026, 4, 2, 9, 30))];

    test(`the history opens with ${kind} and keeps every value, undated last`, () => {
        const source = records(), before = structuredClone(source), view = sheet(source);
        const [latest] = view.summary();
        assert.ok(latest?.[1]?.startsWith('11 '), latest?.[1]);
        assert.deepEqual(latest?.slice(2), ['02/05/2026', '+4']);
        const history = view.history();
        assert.deepEqual(view.lines(history).map(([date, value]) => [date, value?.split(' ')[0]]),
            [['02/05/2026', '11'], ['10/04/2026', '7'], ['01/01/1970', '6'], [UNDATED, '20']]);
        assert.deepEqual(flatten(history).filter(node => node.type === 'time').map(node => node.props.dateTime ?? null),
            [...[new Date(2026, 4, 2, 9, 30), new Date(2026, 3, 10, 8), new Date(0)].map(date => date.toISOString()), null]);
        assert.ok(String(flatten(history).filter(node => node.type === 'menu').at(-1)?.props['aria-label']).endsWith(` ${UNDATED}`));
        assert.equal(String(find(history, node => node.type === 'path').props.d).match(/M/gu)?.length, 3);
        assert.deepEqual(source, before);
    });

    test(`an undated measure stored as ${kind} gives no variation and stays readable in every view`, () => {
        const other = { code: '8480-6', unitCode: 'mm[Hg]' };
        const view = sheet([row('undated', '20', missing), row('only', '11', new Date(2026, 4, 2)), row('alone', '150', missing, { ...other, refHigh: '140' })]);
        assert.deepEqual(view.summary().map(cells => cells.slice(2)), [['02/05/2026', '–'], [UNDATED, '–']]);
        const byDay = view.view('Per data');
        assert.deepEqual(flatten(byDay).filter(node => node.type === 'h3').map(words), ['Misure del 02 maggio 2026', `Misure ${UNDATED}`]);
        assert.deepEqual(view.lines(byDay).map(([, value]) => value?.split(' ')[0]), ['11', '20', '150']);
        assert.deepEqual(view.lines(view.view('Solo fuori intervallo')).map(cells => cells.slice(2)), [['02/05/2026', '–'], [UNDATED, '–']]);
    });
}
