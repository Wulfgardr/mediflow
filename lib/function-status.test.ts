import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFunctionStatus, parseFunctionStatus, rolloutBlocksFor, FUNCTION_IDS, type FunctionStatusSources } from './function-status.ts';

const time = '2026-09-06T01:00:00.000Z';
const sources: FunctionStatusSources = {
    platform: 'darwin', enabled: { patient_insight: true, smart_import: true, document_synthesis: true },
    ollamaLifecycle: 'available_unqualified', clinicalBinding: { state: 'configured', model: 'synthetic-local:latest' }, who: 'configured',
};
const row = (input: FunctionStatusSources, id: string) => buildFunctionStatus(input, time).functions.find(item => item.id === id)!;

test('a complete configuration never becomes an observed clinical execution', () => {
    const result = buildFunctionStatus(sources, time);
    assert.deepEqual(result.functions.map(item => item.id), FUNCTION_IDS);
    assert.ok(result.functions.every(item => item.state === 'unverified' && item.lastExecutionAt === null));
    assert.equal(result.check, 'configuration_only');
    assert.deepEqual(parseFunctionStatus(JSON.parse(JSON.stringify(result))), result);
});
test('off overrides provider configuration; missing and revoked providers stay distinct', () => {
    assert.equal(row({ ...sources, enabled: { ...sources.enabled, patient_insight: false } }, 'patient_insight').state, 'off');
    assert.equal(row({ ...sources, ollamaLifecycle: 'missing' }, 'patient_insight').state, 'needs_setup');
    for (const lifecycle of ['revoked', 'degraded', 'corrupt', 'unknown']) {
        assert.equal(row({ ...sources, ollamaLifecycle: lifecycle }, 'smart_import').state, 'blocked');
    }
    assert.equal(row({ ...sources, clinicalBinding: { state: 'invalid', model: null } }, 'document_synthesis').state, 'needs_setup');
});
test('OCR platform support and WHO configuration do not imply successful probes', () => {
    assert.equal(row({ ...sources, platform: 'linux' }, 'document_ocr').state, 'manual');
    assert.equal(row({ ...sources, platform: 'win32' }, 'document_ocr').state, 'manual');
    const expected = { disabled: 'off', credentials_absent: 'needs_setup', configuration_required: 'needs_setup', offline: 'blocked', configured: 'unverified', available: 'observed', unavailable: 'blocked' };
    for (const [who, state] of Object.entries(expected)) {
        const result = row({ ...sources, who: who as FunctionStatusSources['who'] }, 'icd11');
        assert.equal(result.state, state);
        assert.equal(result.lastExecutionAt, null);
    }
});
test('incomplete, duplicate, invalid and falsely timestamped snapshots are rejected', () => {
    const valid = buildFunctionStatus(sources, time);
    for (const value of [null, {}, { ...valid, checkedAt: 'yesterday' }, { ...valid, functions: valid.functions.slice(1) },
        { ...valid, functions: [...valid.functions.slice(1), valid.functions[1]] },
        { ...valid, functions: valid.functions.map(item => ({ ...item, state: 'available' })) },
        { ...valid, functions: valid.functions.map(item => ({ ...item, lastExecutionAt: time })) }]) {
        assert.throws(() => parseFunctionStatus(value));
    }
});

/* observation failure cannot be presented as missing configuration. */
test('read failures remain unavailable even when another prerequisite is missing', () => {
    for (const lifecycle of ['missing', 'available_unqualified']) {
        const result = row({ ...sources, ollamaLifecycle: lifecycle, clinicalBinding: { state: 'unavailable', model: null } }, 'patient_insight');
        assert.equal(result.state, 'unavailable');
        assert.match(result.reason, /Rileggi lo stato/);
    }
    assert.equal(row({ ...sources, ollamaLifecycle: 'unavailable' }, 'smart_import').state, 'unavailable');
    const long = buildFunctionStatus({ ...sources, clinicalBinding: { state: 'configured', model: 'a'.repeat(674) } }, time);
    assert.doesNotThrow(() => parseFunctionStatus(long));
});

test('status reports each persisted model default and denies stale preferences independently', () => {
    const input: FunctionStatusSources = { ...sources, functionBindings: {
        patient_insight: { state: 'configured', model: 'synthetic-alternative:1' },
        document_synthesis: { state: 'invalid', model: null },
    } };
    assert.equal(row(input, 'patient_insight').model, 'synthetic-alternative:1');
    assert.equal(row(input, 'patient_insight').state, 'unverified');
    assert.equal(row(input, 'smart_import').model, 'synthetic-local:latest');
    assert.equal(row(input, 'document_synthesis').state, 'needs_setup');
    assert.equal(row({ ...input, enabled: { ...input.enabled, document_synthesis: false } }, 'document_synthesis').state, 'off');
});

test('il pannello riconosce soltanto righe complete con uno stato testuale del registro', () => {
    const valid = buildFunctionStatus(sources, time);
    for (const row of [{ state: ['off'] }, { model: '😀'.repeat(300) }, { credential: 'unexpected' }]) {
        assert.throws(() => parseFunctionStatus({ ...valid, functions: [{ ...valid.functions[0], ...row }, ...valid.functions.slice(1)] }));
    }
});

test('un modello segnalato dalle verifiche non risulta bloccato, perché la funzione resta attiva', () => {
    for (const block of ['hold', 'rollback-required'] as const) {
        const input: FunctionStatusSources = { ...sources, rolloutBlocked: { patient_insight: block } };
        assert.equal(row(input, 'patient_insight').state, 'unverified');
        assert.match(row(input, 'patient_insight').reason, /segnalano problemi su questo modello, ma la funzione resta attiva/u);
        assert.equal(row(input, 'smart_import').state, 'unverified');
        assert.equal(row({ ...input, enabled: { ...input.enabled, patient_insight: false } }, 'patient_insight').state, 'off');
        assert.equal(row({ ...input, ollamaLifecycle: 'missing' }, 'patient_insight').state, 'needs_setup');
        assert.equal(row({ ...input, ollamaLifecycle: 'unavailable' }, 'patient_insight').state, 'unavailable');
        assert.equal(row({ ...input, clinicalBinding: { state: 'invalid', model: null } }, 'patient_insight').state, 'needs_setup');
        assert.doesNotThrow(() => parseFunctionStatus(buildFunctionStatus(input, time)));
    }
});

test('gli esiti delle verifiche segnalano soltanto le funzioni che usano il modello esaminato', () => {
    const bindings: FunctionStatusSources['functionBindings'] = {
        patient_insight: { state: 'configured', model: 'synthetic-held' },
        smart_import: { state: 'configured', model: 'synthetic-ready:8b' },
        document_synthesis: { state: 'configured', model: 'synthetic-held:latest' },
    };
    const held = { lane: 'patient_insight', report: { status: 'hold', selectedModel: ' synthetic-held:latest ', blockers: [] } } as const;
    assert.deepEqual(rolloutBlocksFor([held, { lane: 'smart_import', report: { status: 'shadow-ready', selectedModel: 'synthetic-ready:8b' } }], bindings),
        { patient_insight: 'hold', document_synthesis: 'hold' });
    assert.deepEqual(rolloutBlocksFor([held, { lane: 'redaction', report: { status: 'rollback-required', selectedModel: 'synthetic-held' } }], bindings),
        { patient_insight: 'rollback-required', document_synthesis: 'rollback-required' });
});

test('un esito assente o illeggibile non inventa un blocco', () => {
    const bindings: FunctionStatusSources['functionBindings'] = { patient_insight: { state: 'unavailable', model: null } };
    for (const report of [undefined, null, 'synthetic', {}, { status: 'hold', selectedModel: null }, { status: 'hold', selectedModel: '' }, { status: 'sconosciuto', selectedModel: 'synthetic-held' }]) {
        assert.deepEqual(rolloutBlocksFor([{ lane: 'patient_insight', report }], bindings), {});
    }
    assert.deepEqual(rolloutBlocksFor([], undefined), {});
});
