import assert from 'node:assert/strict';
import test from 'node:test';
import {
    createFabricCloudEgressPort, isCloudEgressOpen, PROVIDER_EGRESS_DENIALS, PROVIDER_EGRESS_FAILURES, ProviderEgressPortError,
    type CloudEgressGate, type CloudEgressPortOutcome, type FabricCloudEgressRequest, type ProviderEgressStatusView,
} from './egress-port.ts';

const SHA = 'a'.repeat(64);
const MODEL = 'synthetic-cloud-model';
const OPEN: ProviderEgressStatusView = {
    declaration: { legalBasis: 'synthetic' },
    providers: [{ provider: 'openai', model: MODEL, enabled: true, clinicalMeasure: 'synthetic-measure' }],
};
type Admitted = Extract<CloudEgressPortOutcome, { kind: 'admitted' }>;

function admitted(overrides: Partial<Admitted> = {}): Admitted {
    return {
        kind: 'admitted', capability: 'dossier_step_entries', provider: 'openai', model: MODEL, bodySha256: SHA,
        redactionProof: { engineId: 'synthetic-engine', promotionEvidenceRef: 'synthetic-promotion' },
        execute: async () => ({ content: 'synthetic', latencyMs: 1 }),
        ...overrides,
    };
}

function portFor(evaluate: CloudEgressGate['evaluateCloudEgressPort']) {
    const calls: unknown[] = [];
    const port = createFabricCloudEgressPort({
        providerEgressStatus: () => OPEN,
        evaluateCloudEgressPort(request) { calls.push(request); return evaluate(request); },
    });
    return { port, calls };
}

const clinical: FabricCloudEgressRequest = {
    capability: 'dossier_step_entries', provider: 'openai', payloadKind: 'redacted_text', preparedHandle: Object.freeze({}),
};
function untyped(value: unknown) {
    const box: object = { value };
    return Reflect.get(box, 'value');
}
const denied = (reason: string) => ({ kind: 'denied', reason });

test('audio, PDF e immagini grezzi si fermano prima del canale', () => {
    const { port, calls } = portFor(() => admitted());
    for (const payloadKind of ['raw_audio', 'raw_pdf', 'raw_image'] as const) {
        assert.deepEqual(port.evaluate({ ...clinical, payloadKind }), denied('raw_media_forbidden'));
        assert.deepEqual(port.evaluate({ ...clinical, capability: 'ocr', payloadKind }), denied('raw_media_forbidden'));
    }
    assert.equal(calls.length, 0);
});

test('capacità, provider, formato e maniglia non validi si fermano prima del canale', () => {
    const { port, calls } = portFor(() => admitted());
    assert.deepEqual(port.evaluate({ ...clinical, capability: 'patient_insight' }), denied('capability_unsupported'));
    assert.deepEqual(port.evaluate({ ...clinical, provider: 'ollama' }), denied('input_invalid'));
    assert.deepEqual(port.evaluate(untyped({ ...clinical, payloadKind: 'plain_text' })), denied('input_invalid'));
    for (const preparedHandle of [undefined, null, 'synthetic text', []]) {
        assert.deepEqual(port.evaluate({ ...clinical, preparedHandle }), denied('redaction_unproven'));
    }
    assert.equal(calls.length, 0);
});

test('tutti e nove i dinieghi del canale restano tipizzati', () => {
    assert.equal(PROVIDER_EGRESS_DENIALS.length, 9);
    for (const reason of PROVIDER_EGRESS_DENIALS) {
        assert.deepEqual(portFor(() => ({ kind: 'denied', reason })).port.evaluate(clinical), denied(reason));
        const throwing = portFor(() => { throw Object.assign(new Error('synthetic'), { code: reason }); });
        assert.deepEqual(throwing.port.evaluate(clinical), denied(reason));
    }
    assert.deepEqual(portFor(() => untyped({ kind: 'denied', reason: 'new_reason' })).port.evaluate(clinical), denied('input_invalid'));
    assert.deepEqual(portFor(() => { throw new Error('private text'); }).port.evaluate(clinical), denied('input_invalid'));
    assert.deepEqual(portFor(() => untyped(null)).port.evaluate(clinical), denied('input_invalid'));
});

test('un esito ammesso incoerente o senza promozione della redazione è negato', () => {
    for (const overrides of [
        { kind: 'other' }, { provider: 'anthropic' }, { capability: 'patient_insight' }, { model: '  ' },
        { bodySha256: 'short' }, { bodySha256: { toString: () => SHA } }, { execute: 'not-a-function' },
        { redactionProof: { engineId: '   ', promotionEvidenceRef: 'synthetic-promotion' } },
    ]) {
        assert.deepEqual(portFor(() => admitted(untyped(overrides))).port.evaluate(clinical), denied('input_invalid'));
    }
    const closedPort = createFabricCloudEgressPort({
        providerEgressStatus: () => ({ declaration: { legalBasis: 'synthetic' }, providers: [{ provider: 'openai', model: MODEL, enabled: true, clinicalMeasure: null }] }),
        evaluateCloudEgressPort: () => admitted(),
    });
    assert.deepEqual(closedPort.evaluate(clinical), denied('model_unmeasured'));
    for (const promotionEvidenceRef of [null, '   ']) {
        const unpromoted = { redactionProof: { engineId: 'synthetic-engine', promotionEvidenceRef } };
        assert.deepEqual(portFor(() => admitted(unpromoted)).port.evaluate(clinical), denied('redaction_not_promoted'));
    }
    const unpromoted = { redactionProof: { engineId: 'synthetic-engine', promotionEvidenceRef: null } };
    const trial = portFor(() => admitted(unpromoted)).port.evaluate({
        ...clinical, payloadKind: 'synthetic_trial', preparedHandle: null, syntheticInput: 'synthetic',
    });
    assert.equal(trial.kind, 'admitted');
});

test('senza la conferma esatta dell’impronta l’invio non parte', async () => {
    let sends = 0;
    const { port } = portFor(() => admitted({ execute: async () => { sends += 1; return { content: 'synthetic', latencyMs: 1 }; } }));
    const outcome = port.evaluate(clinical);
    assert.ok(outcome.kind === 'admitted');
    for (const confirmation of ['', 'b'.repeat(64), SHA.toUpperCase()]) {
        await assert.rejects(outcome.execute(confirmation), error => error instanceof ProviderEgressPortError && error.code === 'egress_changed');
    }
    assert.equal(sends, 0);
    assert.deepEqual(await outcome.execute(SHA), { content: 'synthetic', latencyMs: 1 });
    assert.equal(sends, 1);
});

test('tutti e cinque i guasti di invio restano tipizzati e non espongono il testo originale', async () => {
    assert.equal(PROVIDER_EGRESS_FAILURES.length, 5);
    for (const [code, expected] of [...PROVIDER_EGRESS_FAILURES.map(item => [item, item]), ['ECONNRESET', 'provider_failed']]) {
        const outcome = portFor(() => admitted({
            execute: async () => { throw Object.assign(new Error('private text'), { code }); },
        })).port.evaluate(clinical);
        assert.ok(outcome.kind === 'admitted');
        await assert.rejects(outcome.execute(SHA), error => error instanceof ProviderEgressPortError
            && error.code === expected && !error.message.includes('private text') && error.cause === undefined);
    }
    for (const malformed of [null, {}, { content: 123, latencyMs: 1 }, { content: 'ok', latencyMs: Number.NaN }]) {
        const outcome = portFor(() => admitted({ execute: async () => untyped(malformed) })).port.evaluate(clinical);
        assert.ok(outcome.kind === 'admitted');
        await assert.rejects(outcome.execute(SHA), error => error instanceof ProviderEgressPortError && error.code === 'response_invalid');
    }
});

test('il canale è aperto solo con dichiarazione, provider acceso, stesso modello e misura clinica', () => {
    const route = { provider: 'openai', model: MODEL };
    const row = { provider: 'openai', model: MODEL, enabled: true, clinicalMeasure: 'synthetic-measure' } as const;
    assert.equal(isCloudEgressOpen(OPEN, 'dossier_step_entries', route), true);
    assert.equal(isCloudEgressOpen(null, 'dossier_step_entries', route), false);
    assert.equal(isCloudEgressOpen(OPEN, 'patient_insight', route), false);
    assert.equal(isCloudEgressOpen(OPEN, 'dossier_step_entries', { ...route, model: 'other' }), false);
    assert.equal(isCloudEgressOpen({ ...OPEN, declaration: null }, 'dossier_step_entries', route), false);
    for (const change of [{ enabled: false }, { clinicalMeasure: null }, { clinicalMeasure: '   ' }, { provider: 'anthropic' as const }]) {
        assert.equal(isCloudEgressOpen({ ...OPEN, providers: [{ ...row, ...change }] }, 'dossier_step_entries', route), false);
    }
    const withoutMeasure = { provider: 'openai', model: MODEL, enabled: true } as const;
    assert.equal(isCloudEgressOpen({ ...OPEN, providers: [withoutMeasure] }, 'dossier_step_entries', route), false);
});
