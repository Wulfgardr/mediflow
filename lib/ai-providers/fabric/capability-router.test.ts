import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';
import {
    createCapabilityRouter, createCapabilityRouteRegistry, createReadinessCache, projectFabricCapabilityAvailability, resolveCapabilityRoute,
    summarizeLatencySamples, type CapabilityExecutionRequest, type CapabilityGates, type CapabilityQualificationVerdict, type CapabilityRoute,
    type LocalProviderAdapter,
} from './capability-router.ts';
import { FABRIC_CAPABILITY_DESCRIPTORS } from './catalog.ts';
import { DETERMINISTIC_CAPABILITY_IDS, FabricPolicyError, GENERATIVE_CAPABILITY_IDS, type GenerativeCapabilityId } from './contract.ts';
import { createFabricCloudEgressPort, PROVIDER_EGRESS_DENIALS, PROVIDER_EGRESS_FAILURES, type CloudEgressPortOutcome,
    type ProviderEgressStatusView } from './egress-port.ts';
import { VENUE_OBSERVATION_STATES } from './routing-observability.ts';

const SHA = 'c'.repeat(64);
const QUALIFIED: CapabilityQualificationVerdict = { status: 'qualified', measureRef: 'synthetic-measure', qualifiedAt: '2026-12-01T00:00:00.000Z' };
const UNQUALIFIED: CapabilityQualificationVerdict = { status: 'available_unqualified', reason: 'synthetic' };
const BLOCKED: readonly CapabilityQualificationVerdict[] = [
    UNQUALIFIED, { status: 'hold', blockers: ['synthetic'] }, { status: 'rollback_required', blockers: ['synthetic'] }, { status: 'unmeasured' },
];
const EVIDENCE = { runtimeVersion: '1', weightsDigest: 'w', corpusDigest: 'c', bidirectionalCriticalCount: 0, peakVramGb: null, swapDeltaMb: null };
const KILL_SWITCHES = {
    aiPatientInsightKillSwitch: 'enabled', aiSmartImportKillSwitch: 'enabled', aiDocumentSynthesisKillSwitch: 'enabled', aiTreatmentReasoningKillSwitch: 'enabled',
} as const;
const OLLAMA: CapabilityRoute = { provider: 'ollama', venue: 'local_process', model: 'synthetic-a' };
const SECONDARY: CapabilityRoute = { provider: 'local_secondary', venue: 'local_process', model: 'synthetic-b' };
const HOME: CapabilityRoute = { provider: 'mlx_local', venue: 'home_base', model: 'synthetic-c' };
const CLOUD: CapabilityRoute = { provider: 'openai', venue: 'cloud', model: 'synthetic-cloud' };

function untyped(value: unknown) {
    const box: object = { value };
    return Reflect.get(box, 'value');
}

function fakeAdapter(ref: CapabilityRoute, overrides: Partial<LocalProviderAdapter> = {}) {
    const models: string[] = [];
    const calls = { probes: 0, models };
    const adapter: LocalProviderAdapter = untyped({
        provider: ref.provider, venue: ref.venue,
        probe: async () => { calls.probes += 1; return 'available'; },
        invoke: async ({ model }: { model: string }) => { calls.models.push(model); return `${ref.provider}:${model}`; },
        ...overrides,
    });
    return { adapter, calls };
}

const qualify = (capability: GenerativeCapabilityId, route: CapabilityRoute, verdict: CapabilityQualificationVerdict = QUALIFIED) => ({ capability, ...route, verdict });
const gatesWith = (...qualifications: CapabilityGates['qualifications']): CapabilityGates => ({ killSwitches: KILL_SWITCHES, qualifications });
const insight: CapabilityExecutionRequest = { capability: 'patient_insight', dataClass: 'clinical', input: 'synthetic' };

function insightRouter(overrides: Partial<LocalProviderAdapter> = {}, gates = gatesWith(qualify('patient_insight', OLLAMA)), timeoutMs = 1_000) {
    const primary = fakeAdapter(OLLAMA, overrides);
    const spare = fakeAdapter(SECONDARY);
    const registry = createCapabilityRouteRegistry({ adapters: [primary.adapter, spare.adapter], routes: { patient_insight: OLLAMA } });
    return { router: createCapabilityRouter({ registry, gates: () => gates, timeoutMs }), primary, spare, registry };
}

async function denialOf(pending: ReturnType<ReturnType<typeof createCapabilityRouter>['execute']>) {
    const result = await pending;
    assert.ok(result.outcome === 'denied');
    assert.equal(result.fallback, 'none');
    assert.equal('value' in result, false);
    return [result.denialCode, result.reason];
}

const keepAlive = (ms: number) => new Promise<void>(resolve => { setTimeout(resolve, ms); });

test('le 11 capacità deterministiche funzionano senza alcun provider IA', () => {
    const registry = createCapabilityRouteRegistry();
    const rows = projectFabricCapabilityAvailability({ registry, gates: { killSwitches: {}, qualifications: [] }, readiness: [], egress: null });
    assert.equal(rows.length, 18);
    assert.equal(DETERMINISTIC_CAPABILITY_IDS.length, 11);
    for (const capability of DETERMINISTIC_CAPABILITY_IDS) {
        assert.deepEqual(resolveCapabilityRoute(registry, capability), {
            capability, class: 'deterministic', provider: 'in_house', venue: 'local_process', model: null, egress: 'none',
            requiresQualification: false, fallback: 'none',
        });
        assert.equal(rows.find(row => row.capability === capability)?.state, 'deterministic_available');
    }
    for (const capability of GENERATIVE_CAPABILITY_IDS) {
        assert.equal(resolveCapabilityRoute(registry, capability), null);
        assert.equal(rows.find(row => row.capability === capability)?.state, 'unavailable');
    }
});

test('capacità diverse usano provider diversi e ogni busta resta una proposta', async () => {
    const first = fakeAdapter(OLLAMA);
    const second = fakeAdapter(SECONDARY);
    const registry = createCapabilityRouteRegistry({
        adapters: [first.adapter, second.adapter], routes: { patient_insight: OLLAMA, document_synthesis: SECONDARY },
    });
    const gates = gatesWith(qualify('patient_insight', OLLAMA), qualify('document_synthesis', SECONDARY));
    const router = createCapabilityRouter({ registry, gates: () => gates });
    for (const [capability, route] of [['patient_insight', OLLAMA], ['document_synthesis', SECONDARY]] as const) {
        const result = await router.execute({ capability, dataClass: 'clinical', input: 'synthetic' });
        assert.ok(result.outcome === 'completed');
        const { requestId, ...receipt } = result.receipt;
        assert.match(requestId, /^[0-9a-f-]{36}$/);
        assert.deepEqual(receipt, { schemaVersion: 'mediflow.ai.capability-route.v1', capability, ...route, egress: 'none', fallbackCount: 0 });
        assert.equal(result.value, `${route.provider}:${route.model}`);
        assert.deepEqual([result.reviewRequired, result.apply, result.clinicalWrites, result.qualification], [true, 'none', 0, 'qualified']);
        assert.deepEqual(result.provenance, {
            operation: 'synthesis', dataClass: 'clinical', contractSchema: 'mediflow.ai.extract.v1', measureRef: 'synthetic-measure', egressSha256: null,
        });
        assert.ok(result.latencyMs >= 0);
    }
    assert.deepEqual([first.calls.models, second.calls.models], [['synthetic-a'], ['synthetic-b']]);
});

test('il registro rifiuta provider mascherati, doppi, rotte orfane e cloud senza porta', () => {
    const { adapter } = fakeAdapter(OLLAMA);
    for (const configuration of [
        { adapters: [fakeAdapter({ ...OLLAMA, provider: 'openai' }).adapter] },
        { adapters: [fakeAdapter({ ...OLLAMA, provider: 'in_house' }).adapter] },
        { adapters: [fakeAdapter({ ...OLLAMA, provider: 'Nome Paziente' }).adapter] },
        { adapters: [fakeAdapter({ ...OLLAMA, venue: 'cloud' }).adapter] },
        { adapters: [adapter, adapter] },
        { adapters: [adapter], routes: { patient_insight: SECONDARY } },
        { adapters: [adapter], routes: { patient_insight: { ...OLLAMA, model: ' ' } } },
        { adapters: [adapter], routes: { icd_lookup: OLLAMA } },
        { adapters: [adapter], routes: { dossier_step_entries: CLOUD } },
    ]) {
        assert.throws(() => createCapabilityRouteRegistry(untyped(configuration)), error => error instanceof FabricPolicyError && error.code === 'policy_invalid');
    }
});

test('guasto, scadenza, annullamento e provider non pronto negano senza ripiego', async () => {
    const hang = () => new Promise<never>(() => {});
    const failing = insightRouter({ invoke: async () => { throw new Error('synthetic'); } });
    assert.deepEqual(await denialOf(failing.router.execute(insight)), ['provider_failed', null]);

    const slow = insightRouter({ invoke: hang }, undefined, 20);
    const [timedOut] = await Promise.all([denialOf(slow.router.execute(insight)), keepAlive(60)]);
    assert.deepEqual(timedOut, ['execution_timeout', null]);

    const controller = new AbortController();
    const aborted = insightRouter({ invoke: hang });
    setTimeout(() => controller.abort(), 10);
    assert.deepEqual(await denialOf(aborted.router.execute({ ...insight, signal: controller.signal })), ['execution_aborted', null]);
    assert.deepEqual(await denialOf(aborted.router.execute({ ...insight, signal: AbortSignal.abort() })), ['execution_aborted', null]);

    for (const state of VENUE_OBSERVATION_STATES.filter(item => item !== 'available')) {
        const unready = insightRouter({ probe: async () => state });
        assert.deepEqual(await denialOf(unready.router.execute(insight)), [`provider_${state}`, null]);
        assert.equal(unready.primary.calls.models.length, 0);
        assert.deepEqual(unready.spare.calls, { probes: 0, models: [] });
    }
    for (const { spare } of [failing, slow, aborted]) assert.deepEqual(spare.calls, { probes: 0, models: [] });
});

test('in clinica passa solo il modello qualificato e il diniego precede la sonda', async () => {
    for (const verdict of BLOCKED) {
        const { router, primary } = insightRouter({}, gatesWith(qualify('patient_insight', OLLAMA, verdict)));
        const expected = verdict.status === 'rollback_required' ? 'model_rollback_required' : 'model_unqualified';
        assert.deepEqual(await denialOf(router.execute(insight)), [expected, null]);
        assert.deepEqual(primary.calls, { probes: 0, models: [] });
    }
});

test('il verdetto vale solo per quella capacità, quel provider, quella sede e quel modello', async () => {
    const row = qualify('patient_insight', OLLAMA);
    for (const qualifications of [
        [], [{ ...row, model: 'other' }], [{ ...row, provider: 'local_secondary' }], [{ ...row, venue: 'home_base' as const }],
        [{ ...row, capability: 'smart_import' as const }], [row, qualify('patient_insight', OLLAMA, UNQUALIFIED)],
        [qualify('patient_insight', OLLAMA, untyped({ ...QUALIFIED, measureRef: ' ' }))],
        [qualify('patient_insight', OLLAMA, untyped({ ...QUALIFIED, qualifiedAt: 'mai' }))],
    ]) {
        assert.deepEqual(await denialOf(insightRouter({}, gatesWith(...qualifications)).router.execute(insight)), ['model_unqualified', null]);
    }
});

test('errori critici bidirezionali o conteggio non valido annullano un verdetto qualified', async () => {
    for (const count of [1, 7, -1, 0.5, Number.NaN, Number.POSITIVE_INFINITY, null, undefined, '0']) {
        const verdict = untyped({ ...QUALIFIED, localEvidence: { ...EVIDENCE, bidirectionalCriticalCount: count } });
        const gates = gatesWith(qualify('patient_insight', OLLAMA, verdict));
        const { router, registry, primary } = insightRouter({}, gates);
        assert.deepEqual(await denialOf(router.execute(insight)), ['model_unqualified', null], String(count));
        assert.deepEqual(await denialOf(router.execute({ ...insight, mode: 'synthetic_trial', dataClass: 'synthetic_fixture' })), ['model_unqualified', null]);
        assert.equal(primary.calls.models.length, 0);
        const readiness = [{ ...OLLAMA, state: 'available', observedAtMs: 0, latencyMs: 0 } as const];
        const row = projectFabricCapabilityAvailability({ registry, gates, readiness, egress: null }).find(item => item.capability === 'patient_insight');
        assert.deepEqual([row?.state, row?.qualification], ['proposal_unqualified', 'hold']);
    }
    for (const invalidVerdict of [{}, { status: 'ready' }, { status: undefined }, null]) {
        const gates = gatesWith(qualify('patient_insight', OLLAMA, untyped(invalidVerdict)));
        const { router, registry, primary } = insightRouter({}, gates);
        assert.deepEqual(await denialOf(router.execute(insight)), ['model_unqualified', null]);
        assert.deepEqual(await denialOf(router.execute({ ...insight, mode: 'synthetic_trial', dataClass: 'synthetic_fixture' })), ['model_unqualified', null]);
        assert.equal(primary.calls.models.length, 0);
        const readiness = [{ ...OLLAMA, state: 'available', observedAtMs: 0, latencyMs: 0 } as const];
        const row = projectFabricCapabilityAvailability({ registry, gates, readiness, egress: null }).find(item => item.capability === 'patient_insight');
        assert.deepEqual([row?.state, row?.qualification], ['proposal_unqualified', 'hold']);
    }
    for (const invalidEvidence of [
        null, false, 0, '',
        { ...EVIDENCE, runtimeVersion: '  ' },
        { ...EVIDENCE, weightsDigest: '' },
        { ...EVIDENCE, corpusDigest: ' ' },
    ]) {
        const gates = gatesWith(qualify('patient_insight', OLLAMA, untyped({ ...QUALIFIED, localEvidence: invalidEvidence })));
        assert.deepEqual(await denialOf(insightRouter({}, gates).router.execute(insight)), ['model_unqualified', null]);
    }
    for (const invalidDate of [0, 2026, null]) {
        const gates = gatesWith(qualify('patient_insight', OLLAMA, untyped({ ...QUALIFIED, qualifiedAt: invalidDate })));
        assert.deepEqual(await denialOf(insightRouter({}, gates).router.execute(insight)), ['model_unqualified', null]);
    }
    for (const badTimeout of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
        assert.deepEqual(await denialOf(insightRouter().router.execute({ ...insight, timeoutMs: badTimeout })), ['execution_timeout', null]);
    }
    const sparseRegistry = createCapabilityRouteRegistry({ adapters: [fakeAdapter(OLLAMA).adapter], routes: untyped({ patient_insight: undefined, ocr: OLLAMA }) });
    assert.equal(resolveCapabilityRoute(sparseRegistry, untyped('toString')), null);
    assert.equal(resolveCapabilityRoute(sparseRegistry, 'ocr'), null);
    const clean = gatesWith(qualify('patient_insight', OLLAMA, { ...QUALIFIED, localEvidence: EVIDENCE }));
    assert.equal((await insightRouter({}, clean).router.execute(insight)).outcome, 'completed');
});

test('un declassamento di qualifica durante una prova sintetica scarta il risultato invece di dichiararlo qualificato', async () => {
    let gates = gatesWith(qualify('patient_insight', OLLAMA));
    const { adapter } = fakeAdapter(OLLAMA, {
        invoke: async () => {
            gates = gatesWith(qualify('patient_insight', OLLAMA, UNQUALIFIED));
            return 'synthetic';
        },
    });
    const registry = createCapabilityRouteRegistry({ adapters: [adapter], routes: { patient_insight: OLLAMA } });
    const router = createCapabilityRouter({ registry, gates: () => gates });
    assert.deepEqual(await denialOf(router.execute({ ...insight, mode: 'synthetic_trial', dataClass: 'synthetic_fixture' })), ['model_unqualified', null]);
});

test('stesso percorso sintetico con inventario Ollama vuoto vs modello qualificato mock senza ripiego cloud', async () => {
    const model = 'synthetic-qualified:latest';
    const route: CapabilityRoute = { provider: 'ollama', venue: 'local_process', model };
    let installedModels: readonly string[] = [];
    let cloudCalls = 0;
    const cloudEgress = createFabricCloudEgressPort({
        providerEgressStatus: () => OPEN_STATUS,
        evaluateCloudEgressPort: () => {
            cloudCalls += 1;
            return admitted(send);
        },
    });
    const local = fakeAdapter(route, {
        probe: async () => installedModels.includes(model) ? 'available' : 'degraded',
    });
    const registry = createCapabilityRouteRegistry({
        adapters: [local.adapter],
        cloudEgress,
        routes: { patient_insight: route, dossier_step_entries: CLOUD },
    });
    const gates = gatesWith(qualify('patient_insight', route, { ...QUALIFIED, localEvidence: EVIDENCE }));
    const readiness = createReadinessCache();
    const router = createCapabilityRouter({ registry, gates: () => gates, readiness });

    const emptyObservation = await readiness.observe(local.adapter);
    assert.equal(emptyObservation.state, 'degraded');
    const emptyProjection = projectFabricCapabilityAvailability({ registry, gates, readiness: [emptyObservation], egress: null });
    assert.equal(emptyProjection.filter(row => row.class === 'deterministic').every(row => row.state === 'deterministic_available'), true);
    const emptyInsightRow = emptyProjection.find(row => row.capability === 'patient_insight');
    assert.deepEqual([emptyInsightRow?.state, emptyInsightRow?.denialCode], ['provider_unavailable', 'provider_degraded']);
    assert.deepEqual(await denialOf(router.execute({ capability: 'patient_insight', dataClass: 'synthetic_fixture', input: 'synthetic' })), ['provider_degraded', null]);
    assert.deepEqual([local.calls.models.length, cloudCalls], [0, 0]);

    installedModels = [model];
    readiness.invalidateReadiness(route);
    const readyObservation = await readiness.observe(local.adapter);
    assert.equal(readyObservation.state, 'available');
    const readyProjection = projectFabricCapabilityAvailability({ registry, gates, readiness: [readyObservation], egress: null });
    assert.equal(readyProjection.filter(row => row.class === 'deterministic').every(row => row.state === 'deterministic_available'), true);
    const readyInsightRow = readyProjection.find(row => row.capability === 'patient_insight');
    assert.deepEqual([readyInsightRow?.state, readyInsightRow?.denialCode], ['proposal_qualified', null]);
    const completed = await router.execute({ capability: 'patient_insight', dataClass: 'synthetic_fixture', input: 'synthetic' });
    assert.ok(completed.outcome === 'completed');
    assert.deepEqual([completed.qualification, completed.receipt.egress, completed.receipt.fallbackCount, completed.provenance.egressSha256, completed.reviewRequired, completed.apply, completed.clinicalWrites], [
        'qualified', 'none', 0, null, true, 'none', 0,
    ]);
    assert.deepEqual([local.calls.models, cloudCalls], [[model], 0]);
});

test('la prova sintetica ammette solo available_unqualified locale su dati sintetici', async () => {
    const trial = { ...insight, mode: 'synthetic_trial', dataClass: 'synthetic_fixture' } as const;
    for (const verdict of BLOCKED) {
        const result = await insightRouter({}, gatesWith(qualify('patient_insight', OLLAMA, verdict))).router.execute(trial);
        if (verdict.status !== 'available_unqualified') assert.equal(result.outcome, 'denied');
        else {
            assert.ok(result.outcome === 'completed');
            assert.deepEqual([result.qualification, result.provenance.measureRef, result.provenance.dataClass], ['unqualified_trial', null, 'synthetic_fixture']);
        }
    }
    const unqualified = insightRouter({}, gatesWith(qualify('patient_insight', OLLAMA, UNQUALIFIED)));
    assert.deepEqual(await denialOf(unqualified.router.execute(untyped({ ...trial, dataClass: 'clinical' }))), ['trial_data_forbidden', null]);
    assert.deepEqual(await denialOf(unqualified.router.execute({ ...insight, dataClass: 'synthetic_fixture' })), ['model_unqualified', null]);
    assert.equal(unqualified.primary.calls.models.length, 0);
});

test('interruttore spento, capacità sconosciuta e sede non fidata negano senza sondare', async () => {
    const off = { ...gatesWith(qualify('patient_insight', OLLAMA)), killSwitches: {} };
    const disabled = insightRouter({}, off);
    assert.deepEqual(await denialOf(disabled.router.execute(insight)), ['capability_disabled', null]);
    assert.equal(disabled.primary.calls.probes, 0);
    for (const capability of ['icd_lookup', 'inesistente', 'toString', 'ocr']) {
        assert.deepEqual(await denialOf(disabled.router.execute(untyped({ ...insight, capability }))), ['capability_unavailable', null]);
    }

    const home = fakeAdapter(HOME);
    const registry = createCapabilityRouteRegistry({ adapters: [home.adapter], routes: { smart_import: HOME } });
    const gates = gatesWith(qualify('smart_import', HOME));
    const request = { ...insight, capability: 'smart_import' } as const;
    assert.deepEqual(await denialOf(createCapabilityRouter({ registry, gates: () => gates }).execute(request)), ['paired_trust_denied', null]);
    assert.equal(home.calls.probes, 0);
    const trusted = createCapabilityRouter({ registry, gates: () => ({ ...gates, reconnection: 'trusted' }) });
    assert.equal((await trusted.execute(request)).outcome, 'completed');
});

test('una revoca durante la sonda o l’esecuzione scarta il risultato', async () => {
    for (const phase of ['probe', 'invoke'] as const) {
        let gates = gatesWith(qualify('patient_insight', OLLAMA));
        const revoke = () => { gates = { ...gates, killSwitches: {} }; };
        const calls: string[] = [];
        const step = (name: string, value: string) => async () => { calls.push(name); if (name === phase) revoke(); return value; };
        const { adapter } = fakeAdapter(OLLAMA, { probe: untyped(step('probe', 'available')), invoke: step('invoke', 'synthetic') });
        const registry = createCapabilityRouteRegistry({ adapters: [adapter], routes: { patient_insight: OLLAMA } });
        assert.deepEqual(await denialOf(createCapabilityRouter({ registry, gates: () => gates }).execute(insight)), ['capability_disabled', null]);
        assert.deepEqual(calls, phase === 'probe' ? ['probe'] : ['probe', 'invoke']);
    }
});

const OPEN_STATUS: ProviderEgressStatusView = {
    declaration: {}, providers: [{ provider: 'openai', model: CLOUD.model, enabled: true, clinicalMeasure: 'synthetic-measure' }],
};

function cloudRouter(evaluate: () => CloudEgressPortOutcome, verdict: CapabilityQualificationVerdict = QUALIFIED) {
    const cloudEgress = createFabricCloudEgressPort({ providerEgressStatus: () => OPEN_STATUS, evaluateCloudEgressPort: evaluate });
    const spare = fakeAdapter(SECONDARY);
    const registry = createCapabilityRouteRegistry({ adapters: [spare.adapter], cloudEgress, routes: { dossier_step_entries: CLOUD } });
    return { router: createCapabilityRouter({ registry, gates: () => gatesWith(qualify('dossier_step_entries', CLOUD, verdict)) }), spare };
}

const admitted = (execute: () => Promise<{ content: string; latencyMs: number }>, model = CLOUD.model): CloudEgressPortOutcome => ({
    kind: 'admitted', capability: 'dossier_step_entries', provider: 'openai', model, bodySha256: SHA,
    redactionProof: { engineId: 'synthetic', promotionEvidenceRef: 'synthetic' }, execute,
});
const send = async () => ({ content: 'synthetic-cloud', latencyMs: 1 });
const cloudPayload = { payloadKind: 'redacted_text', preparedHandle: {}, confirmedSha256: SHA } as const;
const dossier: CapabilityExecutionRequest = { capability: 'dossier_step_entries', dataClass: 'clinical', cloud: cloudPayload };

test('il cloud passa solo dalla porta, con maniglia e impronta confermata', async () => {
    const result = await cloudRouter(() => admitted(send)).router.execute(dossier);
    assert.ok(result.outcome === 'completed');
    assert.deepEqual([result.value, result.receipt.egress, result.provenance.egressSha256], ['synthetic-cloud', 'redacted_explicit_consent', SHA]);

    let sends = 0;
    const counted = cloudRouter(() => admitted(async () => { sends += 1; return send(); }));
    const cases: [Partial<CapabilityExecutionRequest>, string, string][] = [
        [{ cloud: { ...cloudPayload, confirmedSha256: 'd'.repeat(64) } }, 'egress_failed', 'egress_changed'],
        [{ cloud: { ...cloudPayload, preparedHandle: null } }, 'egress_denied', 'redaction_unproven'],
        [{ cloud: { ...cloudPayload, payloadKind: 'synthetic_trial' } }, 'egress_denied', 'redaction_unproven'],
        ...(['raw_audio', 'raw_pdf', 'raw_image'] as const).map((payloadKind): [Partial<CapabilityExecutionRequest>, string, string] =>
            [{ cloud: { ...cloudPayload, payloadKind } }, 'egress_denied', 'raw_media_forbidden']),
    ];
    for (const [change, code, reason] of cases) assert.deepEqual(await denialOf(counted.router.execute(untyped({ ...dossier, ...change }))), [code, reason]);
    const { cloud: omitted, ...withoutCloud } = dossier;
    assert.ok(omitted);
    assert.deepEqual(await denialOf(counted.router.execute(withoutCloud)), ['egress_denied', 'redaction_unproven']);
    assert.equal(sends, 0);
    assert.deepEqual(await denialOf(cloudRouter(() => admitted(send, 'other')).router.execute(dossier)), ['egress_denied', 'model_unmeasured']);
});

test('dinieghi e guasti del cloud arrivano tipizzati e non attivano il provider locale', async () => {
    for (const reason of PROVIDER_EGRESS_DENIALS) {
        const { router, spare } = cloudRouter(() => ({ kind: 'denied', reason }));
        assert.deepEqual(await denialOf(router.execute(dossier)), ['egress_denied', reason]);
        assert.deepEqual(spare.calls, { probes: 0, models: [] });
    }
    for (const code of PROVIDER_EGRESS_FAILURES) {
        const { router, spare } = cloudRouter(() => admitted(async () => { throw Object.assign(new Error('synthetic'), { code }); }));
        assert.deepEqual(await denialOf(router.execute(dossier)), ['egress_failed', code]);
        assert.deepEqual(spare.calls, { probes: 0, models: [] });
    }
    const trial = { ...dossier, mode: 'synthetic_trial', dataClass: 'synthetic_fixture' } as const;
    assert.deepEqual(await denialOf(cloudRouter(() => admitted(send), UNQUALIFIED).router.execute(trial)), ['model_unqualified', null]);
});

test('la cache di disponibilità unisce le sonde, scade, si invalida e resta limitata', async () => {
    let clock = 1_000;
    const cache = createReadinessCache({ ttlMs: 100, maxEntries: 2, now: () => clock });
    const { adapter, calls } = fakeAdapter(OLLAMA);
    const concurrent = await Promise.all(Array.from({ length: 20 }, () => cache.observe(adapter)));
    assert.equal(calls.probes, 1);
    assert.equal(new Set(concurrent).size, 1);
    assert.deepEqual(Object.keys(concurrent[0] ?? {}).sort(), ['latencyMs', 'observedAtMs', 'provider', 'state', 'venue']);
    clock = 1_099;
    await cache.observe(adapter);
    assert.equal(calls.probes, 1);
    clock = 1_100;
    assert.equal(cache.snapshot().length, 0);
    await cache.observe(adapter);
    assert.equal(calls.probes, 2);
    cache.invalidateReadiness(OLLAMA);
    assert.equal(cache.snapshot().length, 0);
    await cache.observe(adapter);
    assert.equal(calls.probes, 3);
    for (const provider of ['second', 'third']) await cache.observe(fakeAdapter({ ...OLLAMA, provider }).adapter);
    assert.deepEqual(cache.snapshot().map(row => row.provider), ['second', 'third']);
});

test('una sonda invalidata mentre è in corso non riempie la cache', async () => {
    const cache = createReadinessCache();
    const release = Promise.withResolvers<'available'>();
    const pending = cache.observe(fakeAdapter(OLLAMA, { probe: () => release.promise }).adapter);
    cache.invalidateReadiness(OLLAMA);
    release.resolve('available');
    await pending;
    assert.equal(cache.snapshot().length, 0);
});

test('sonda bloccata, in errore o con risposta ignota non risulta mai disponibile', async () => {
    const cache = createReadinessCache({ probeTimeoutMs: 15 });
    const states = [
        [() => new Promise<never>(() => {}), 'offline'], [async () => { throw new Error('synthetic'); }, 'offline'], [async () => 'ready', 'unknown'],
    ] as const;
    for (const [index, [probe, expected]] of states.entries()) {
        const { adapter } = fakeAdapter({ ...OLLAMA, provider: `probe_${index}` }, { probe: untyped(probe) });
        const [observation] = await Promise.all([cache.observe(adapter), keepAlive(40)]);
        assert.equal(observation.state, expected);
    }
});

test('misura p50 e p95 della disponibilità a freddo e a caldo', async t => {
    assert.deepEqual(summarizeLatencySamples([]), { count: 0, p50Ms: null, p95Ms: null });
    assert.deepEqual(summarizeLatencySamples([Number.NaN, ...Array.from({ length: 100 }, (_, index) => 100 - index)]), { count: 100, p50Ms: 50, p95Ms: 95 });
    const cache = createReadinessCache({ ttlMs: 60_000 });
    const { adapter } = fakeAdapter(OLLAMA, { probe: async () => { await keepAlive(5); return 'available'; } });
    const cold: number[] = [];
    const warm: number[] = [];
    const measure = async (samples: number[]) => {
        const startedAt = performance.now();
        await cache.observe(adapter);
        samples.push(performance.now() - startedAt);
    };
    for (let round = 0; round < 40; round += 1) {
        cache.invalidateReadiness(OLLAMA);
        await measure(cold);
        await measure(warm);
    }
    const [coldSummary, warmSummary] = [summarizeLatencySamples(cold), summarizeLatencySamples(warm)];
    t.diagnostic(`readiness cold=${JSON.stringify(coldSummary)} warm=${JSON.stringify(warmSummary)}`);
    assert.equal(cache.latency().count, 40);
    assert.ok(coldSummary.p50Ms !== null && warmSummary.p50Ms !== null && warmSummary.p50Ms < coldSummary.p50Ms);

    const { router } = insightRouter();
    for (let round = 0; round < 40; round += 1) await router.execute(insight);
    const { probes, executions } = router.latency();
    t.diagnostic(`router probes=${JSON.stringify(probes)} executions=${JSON.stringify(executions)}`);
    assert.deepEqual([probes.count, executions.count], [1, 40]);
});

test('la proiezione non dichiara mai qualificata una capacità a cui manca una condizione', () => {
    const local = fakeAdapter(OLLAMA).adapter;
    const cloudEgress = createFabricCloudEgressPort({ providerEgressStatus: () => OPEN_STATUS, evaluateCloudEgressPort: () => admitted(send) });
    const verdicts: readonly CapabilityQualificationVerdict[] = [QUALIFIED, ...BLOCKED];
    let combinations = 0;
    for (const route of [OLLAMA, CLOUD]) for (const verdict of verdicts) for (const state of [...VENUE_OBSERVATION_STATES, null]) {
        for (const killSwitch of ['enabled', 'disabled'] as const) for (const egress of [OPEN_STATUS, { ...OPEN_STATUS, declaration: null }, null]) {
            for (const capability of ['document_synthesis', 'dossier_step_entries', 'treatment_reasoning'] as const) {
                const registry = createCapabilityRouteRegistry({ adapters: [local], cloudEgress, routes: { [capability]: route } });
                const gates: CapabilityGates = { killSwitches: { aiDocumentSynthesisKillSwitch: killSwitch }, qualifications: [qualify(capability, route, verdict)] };
                const readiness = state ? [{ ...route, state, observedAtMs: 0, latencyMs: 0 }] : [];
                const row = projectFabricCapabilityAvailability({ registry, gates, readiness, egress }).find(item => item.capability === capability);
                const cloud = route.venue === 'cloud';
                const qualified: boolean = capability !== 'treatment_reasoning' && verdict.status === 'qualified'
                    && (FABRIC_CAPABILITY_DESCRIPTORS[capability].killSwitch === null || killSwitch === 'enabled')
                    && (cloud ? egress === OPEN_STATUS && capability === 'dossier_step_entries' && (state ?? 'available') === 'available' : state === 'available');
                assert.equal(row?.state === 'proposal_qualified', qualified, JSON.stringify({ route, verdict, state, killSwitch, capability }));
                assert.equal(row?.denialCode === null, qualified);
                combinations += 1;
            }
        }
    }
    assert.equal(combinations, 900);
});

test('la proiezione distingue ogni stato condiviso fra interfaccia e canale headless', () => {
    const registry = createCapabilityRouteRegistry({
        adapters: [fakeAdapter(OLLAMA).adapter, fakeAdapter(HOME).adapter],
        cloudEgress: createFabricCloudEgressPort({ providerEgressStatus: () => OPEN_STATUS, evaluateCloudEgressPort: () => admitted(send) }),
        routes: { patient_insight: OLLAMA, document_synthesis: OLLAMA, smart_import: OLLAMA, dossier_step_entries: CLOUD, patient_summary_synthesis: HOME },
    });
    const gates: CapabilityGates = {
        killSwitches: { ...KILL_SWITCHES, aiSmartImportKillSwitch: 'disabled' },
        qualifications: [qualify('patient_insight', OLLAMA), qualify('document_synthesis', OLLAMA, UNQUALIFIED), qualify('patient_summary_synthesis', HOME)],
    };
    const readiness = [OLLAMA, HOME].map(route => ({ ...route, state: 'available', observedAtMs: 0, latencyMs: 0 } as const));
    const rows = projectFabricCapabilityAvailability({ registry, gates, readiness, egress: null });
    const states = Object.fromEntries(rows.filter(row => row.class === 'generative').map(row => [row.capability, row.state]));
    assert.deepEqual(states, {
        patient_insight: 'proposal_qualified', document_synthesis: 'proposal_unqualified', smart_import: 'disabled', ocr: 'unavailable',
        treatment_reasoning: 'unavailable', dossier_step_entries: 'egress_blocked', patient_summary_synthesis: 'provider_unavailable',
    });
    assert.deepEqual(JSON.parse(JSON.stringify(rows)), rows);
});

test('router e porta restano importabili senza moduli server, database o Node', () => {
    const visited = new Set<string>();
    const visit = (url: URL) => {
        if (visited.has(url.href)) return;
        visited.add(url.href);
        const { outputText: runtime } = ts.transpileModule(readFileSync(url, 'utf8'), { compilerOptions: { module: ts.ModuleKind.ESNext, target: ts.ScriptTarget.ESNext } });
        for (const [, specifier = ''] of runtime.matchAll(/\b(?:from|import)\s*\(?\s*'([^']+)'/gu)) {
            assert.match(specifier, /^\.{1,2}\//u, `${url.pathname}: ${specifier}`);
            visit(new URL(`${specifier}.ts`, url));
        }
    };
    visit(new URL('./capability-router.ts', import.meta.url));
    assert.deepEqual([...visited].map(href => href.split('/').pop()).sort(), [
        'capability-router.ts', 'catalog.ts', 'contract.ts', 'deterministic-catalog.ts', 'egress-port.ts', 'generative-catalog.ts',
        'is-record.ts', 'routing-observability.ts',
    ]);
});
