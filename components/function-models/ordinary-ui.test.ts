import * as tooltip from '../../lib/ui/tooltip.ts';
import * as quota from '../../lib/chatgpt-execution/quota-view.ts';
import * as availability from '../../lib/ai-function-availability.ts';
/* @Codex, synthetic component projection, not a live/browser or admission claim. */
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { mountContract } from '../settings/settings-presentation.test-support.ts';

type Node = { type: string | ((props: Record<string, unknown>) => unknown); props: Record<string, unknown> };
const jsx = (type: Node['type'], props: Node['props']) => ({ type, props });
function loadComponent(file: string, exportName: string, state: unknown[] = []) {
    const source = readFileSync(new URL(file, import.meta.url), 'utf8');
    const { outputText } = ts.transpileModule(source + `\nexport { ${exportName} as TestComponent };`, {
        fileName: file, compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, jsx: ts.JsxEmit.ReactJSX } });
    let index = 0; const never = () => { throw new Error('outside synthetic component projection'); };
    const exports: { TestComponent?: (props: Record<string, unknown>) => Node } = {};
    const scopedRequire = (id: string): unknown => {
        if (id === '@/lib/ui/tooltip') return tooltip;
        if (id === '@/components/choice-field') return { ChoiceField: (props: Record<string, unknown>) => jsx('select', props) };
        if (id === '@/components/disclosure') return { Disclosure: (props: Record<string, unknown>) => mountContract('components/disclosure.tsx', 'Disclosure', { props }).render() };
        if (id === '@/lib/chatgpt-execution/quota-view') return quota;
        if (id === '@/lib/ai-function-availability') return availability;
        if (id === 'react/jsx-runtime') return { jsx, jsxs: jsx, Fragment: 'fragment' };
        if (id === 'react') return { useState: (initial: unknown) => [index < state.length ? state[index++] : initial, never] };
        if (id === '@/lib/ai-lane-kill-switch') return { isAiLaneEnabledValue: (v: unknown) => v === 'enabled' };
        if (id === '@/lib/function-models/browser') return { names: { patient_insight: 'Quadro paziente', smart_import: 'Importazione assistita', document_synthesis: 'Sintesi dei documenti', treatment_reasoning: 'Ragionamento terapeutico' }, providerName: () => 'Locale' };
        if (id.endsWith('.module.css')) return { default: {} };
        if (id === '@/components/settings/settings-ui') return { SETTINGS_SECONDARY_BUTTON_CLASS: '', SETTINGS_PRIMARY_BUTTON_CLASS: '' };
        if (['@/components/security-provider', '@/lib/function-models/preview-client', '@/lib/live-query', '@/lib/chatgpt-account/account-browser'].includes(id)) return new Proxy({}, { get: () => never });
        throw new Error(`Unexpected UI import: ${id}`);
    };
    // Only the exact local component bytes above are evaluated; no user text.
    runInNewContext(outputText, { require: scopedRequire, exports }, { filename: file });
    return (props: Record<string, unknown>) => {
        assert.equal(typeof exports.TestComponent, 'function');
        return exports.TestComponent!(props);
    };
}
function nodes(value: unknown): Node[] {
    if (Array.isArray(value)) return value.flatMap(nodes);
    if (!value || typeof value !== 'object') return [];
    const node = value as Node;
    if (typeof node.type === 'function') return nodes(node.type(node.props));
    return [node, ...nodes(node.props.children)];
}
function text(value: unknown): string {
    if (Array.isArray(value)) return value.map(text).join('');
    if (value === null || value === undefined || typeof value === 'boolean') return '';
    if (typeof value !== 'object') return String(value);
    const node = value as Node;
    return text(typeof node.type === 'function' ? node.type(node.props) : node.props.children);
}

test('preference status distinguishes disabled, configured and unavailable without claiming runtime readiness', () => {
    const component = loadComponent('./function-preferences-panel.tsx', 'PreferenceCard');
    const option = { modelOptionId: 'model_option_' + 'a'.repeat(32), label: 'Synthetic local model', provider: 'ollama', state: 'available_unqualified' };
    const row = { id: 'patient_insight', enabled: true, defaultModelOptionId: option.modelOptionId,
        defaultSource: 'host_configuration', bindingState: 'current', options: [option] };
    for (const [change, state, label] of [
        [{ enabled: false }, 'off', 'Disattivata'],
        [{}, 'configured', 'Configurazione locale presente'],
        [{ bindingState: 'stale' }, 'unavailable', 'Configurazione locale non disponibile'],
        [{ options: [{ ...option, state: 'unavailable' }] }, 'unavailable', 'Configurazione locale non disponibile'],
        [{ defaultModelOptionId: null }, 'unavailable', 'Configurazione locale non disponibile'],
    ] as const) {
        const tree = component({ row: { ...row, ...change }, disabled: false, activationSupported: true, account: null, preview() {} });
        const status = nodes(tree).find(node => node.type === 'span' && node.props['data-state']);
        assert.equal(status?.props['data-state'], state);
        assert.equal(text(status), label);
        assert.doesNotMatch(text(tree), /Pronta|runtime verificato/u);
    }
});

test('digest disclosure is identity + bytes + proposal-only, never raw prepared text', () => {
    const component = loadComponent('./function-model-picker.tsx', 'OrdinaryFunctionControls');
    let rawReads = 0;
    const disclosure = { payloadSha256: 'c'.repeat(64), payloadBytes: 100,
        get rawText() { rawReads++; throw new Error('PRIVATE_PROVIDER_SENTINEL'); },
        get redactedText() { rawReads++; throw new Error('PRIVATE_PROVIDER_SENTINEL'); } };
    const view = { loading: false, error: null, state: { phase: 'needs_consent' }, disclosure };
    const tree = component({ client: { remote: {} }, view });
    const content = text(tree);
    assert.match(content, /Impronta del contesto/u);
    assert.doesNotMatch(content, /Verifica contenuto preparato|PRIVATE_PROVIDER_SENTINEL/u);
    assert.match(content, /100 byte/u); assert.doesNotMatch(content, /Questa proposta non modifica la cartella/u);
    assert.ok(content.includes('c'.repeat(64))); assert.equal(rawReads, 0);
    assert.equal(text(nodes(tree).find(n => n.type === 'button' && n.props['data-disclosure-control'])!.props.children), 'Dettagli');
});

test('a terminal remote result exposes explicit fresh preparation, without automatic execution', () => {
    const component = loadComponent('./function-model-picker.tsx', 'OrdinaryFunctionControls');
    let resets = 0;
    const tree = component({ client: { reprepareRemote: () => { resets++; }, remote: {} },
        view: { loading: false, error: null, state: null, completed: true }, needsReprepare: true, canReprepare: true });
    const button = nodes(tree).find(node => node.type === 'button' && text(node.props.children) === 'Nuova preparazione');
    assert.ok(button, 'The completed message must provide its explicit recovery gesture.');
    assert.equal(button.props.disabled, false); assert.equal(resets, 0);
    (button.props.onClick as () => void)(); assert.equal(resets, 1);
});

for (const enabled of [true, false]) test(`retired Treatment Reasoning retains saved configuration read-only with switch ${enabled}`, () => {
    const component = loadComponent('./function-preferences-panel.tsx', 'PreferenceCard');
    const summary = loadComponent('./function-preferences-panel.tsx', 'Description');
    const modelOptionId = 'model_option_' + 'a'.repeat(32);
    const row = { id: 'treatment_reasoning', enabled, defaultSource: 'saved_preference', defaultModelOptionId: modelOptionId,
        options: [] };
    const tree = component({ row, disabled: false, activationSupported: true, account: null, preview() { throw new Error('must not propose'); } });
    for (const projection of [tree, summary({ row })]) {
        assert.match(text(projection), /Non disponibile in questa versione/);
        assert.doesNotMatch(text(projection), /Synthetic saved/);
        assert.match(text(projection), /Preferenza salvata/);
        assert.ok(text(projection).includes(`Interruttore salvato: ${enabled ? 'attivo' : 'spento'}`));
        assert.match(text(projection), /non viene usata in questa versione/);
        assert.doesNotMatch(text(projection), /Pronta|Configurazione locale presente/);
        assert.equal(nodes(projection).filter(n => n.type === 'button' || n.type === 'select').length, 0);
    }
});

test('a changed local default is saved even while its function is off', () => {
    const modelOptionId = `model_option_${'a'.repeat(32)}`;
    const component = loadComponent('./function-preferences-panel.tsx', 'PreferenceCard', ['local', false, modelOptionId]);
    let command: unknown;
    const tree = component({ row: { id: 'patient_insight', enabled: false, defaultSource: 'host_configuration', defaultModelOptionId: modelOptionId,
        bindingState: 'current', options: [{ modelOptionId, label: 'Modello sintetico', provider: 'ollama', state: 'unavailable' }] },
    activationSupported: true, disabled: false, account: null, preview: (value: unknown) => { command = structuredClone(value); } });
    const button = nodes(tree).find(n => n.type === 'button' && n.props.children === 'Anteprima modifica')!;
    (button.props.onClick as () => void)();
    assert.deepEqual(command, { action: 'set', functionId: 'patient_insight', enabled: false, defaultModelOptionId: modelOptionId });
});

test('switching off without changing the model preserves the local binding', () => {
    const modelOptionId = `model_option_${'b'.repeat(32)}`;
    const component = loadComponent('./function-preferences-panel.tsx', 'PreferenceCard', ['local', false, modelOptionId]);
    let command: unknown;
    const tree = component({ row: { id: 'patient_insight', enabled: true, defaultSource: 'saved_preference', defaultModelOptionId: modelOptionId,
        bindingState: 'stale', options: [] }, activationSupported: true, disabled: false, account: null, preview: (value: unknown) => { command = structuredClone(value); } });
    const button = nodes(tree).find(n => n.type === 'button' && n.props.children === 'Anteprima modifica')!;
    (button.props.onClick as () => void)();
    assert.deepEqual(command, { action: 'set_activation', functionId: 'patient_insight', enabled: false });
});

test('CA refusal shows only the closed public reason in Dettagli', () => {
    const render = loadComponent('./function-model-picker.tsx', 'OrdinaryFunctionControls');
    const tree = render({ client: {}, view: { loading: false, error: 'Preparazione negata', errorReason: 'public_ca_mismatch', settings: null, state: null } });
    assert.match(text(tree), /Autorità di certificazione non corrispondenti/);
    assert.match(text(tree), /public_ca_mismatch/);
    assert.ok(nodes(tree).some(node => text(node.props.children).includes('Dettagli')));
    const unknown = render({ client: {}, view: { loading: false, error: 'Preparazione negata', errorReason: '/private/secret', settings: null, state: null } });
    assert.doesNotMatch(text(unknown), /private|public_ca_mismatch|Autorità di certificazione/);
});
