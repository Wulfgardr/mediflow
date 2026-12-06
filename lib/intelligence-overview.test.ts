import assert from 'node:assert/strict';
import { test } from 'node:test';
import fc from 'fast-check';

import { buildFabricStatusSnapshot } from './ai-providers/fabric/status';
import type { FunctionModelPreferences } from './ai-providers/fabric/function-model-preferences';
import {
    EGRESS_READINGS,
    deriveEgressAnswer,
    deriveIntelligenceOverview,
    parseNetworkOperatingMode,
    parseProviderEgressSummary,
    pendingSwitches,
    readSendingAuthorizations,
    type IntelligenceReadings,
    type MandateSummary,
} from './intelligence-overview';

const NOW = Date.UTC(2026, 11, 2, 9, 0, 0);
const HOUR = 3_600_000;
const fabric = buildFabricStatusSnapshot();
const revision = `sha256_${'a'.repeat(64)}`;
const option = `model_option_${'b'.repeat(32)}`;

function preferences(enabled: boolean): FunctionModelPreferences {
    return {
        schemaVersion: 'mediflow.function-preferences.v2', revision, catalogRevision: revision, check: 'configuration_only',
        presets: ['host_defaults', 'all_off'], apply: 'denied',
        functions: (['patient_insight', 'smart_import', 'document_synthesis', 'treatment_reasoning'] as const).map(id => ({
            id, enabled, defaultModelOptionId: option, defaultSource: 'host_configuration', bindingState: 'current',
            options: [{ modelOptionId: option, label: 'modello-sintetico:8b', provider: 'ollama', state: 'available_unqualified' }],
        })),
    };
}

const allLocal: IntelligenceReadings = {
    fabric: { kind: 'read', value: fabric },
    mandates: { kind: 'read', value: [] },
    network: { kind: 'read', value: 'local-only' },
    chatgpt: { kind: 'read', value: 'disconnected' },
    providers: { kind: 'read', value: { enabledProviders: 0, patientEgressEnabled: false } },
    preferences: { kind: 'read', value: preferences(true) },
    now: NOW,
};

const mandate = (overrides: Partial<MandateSummary> = {}): MandateSummary => ({
    provider: 'openai', allowsClinicalEgress: true, expiresAt: NOW + 4 * HOUR, revokedAt: null, ...overrides,
});

test('tutto locale: la risposta è No soltanto con tutte le letture riuscite', () => {
    const overview = deriveIntelligenceOverview(allLocal);
    assert.deepEqual(overview.egress, { kind: 'no', paths: [] });
    assert.equal(overview.counts.fixedRules, 11);
    assert.equal(overview.counts.onMac, 4);
    assert.equal(overview.counts.external, 0);
    assert.equal(overview.fixedRules?.length, 11);
    assert.ok(overview.fixedRules?.includes('Esportazione FHIR'));
    const byId = new Map(overview.rows.map(row => [row.id, row]));
    for (const id of ['patient_insight', 'document_synthesis', 'smart_import'] as const) {
        assert.equal(byId.get(id)?.leaves.kind, 'no', id);
        assert.deepEqual(byId.get(id)?.status, { kind: 'switch', functionId: id, enabled: true });
        assert.equal(byId.get(id)?.whoDetail, 'modello-sintetico:8b');
    }
    assert.deepEqual(byId.get('treatment_reasoning')?.status, { kind: 'unavailable' });
    assert.equal(byId.get('treatment_reasoning')?.who, 'Non disponibile in questa versione');
    assert.equal(byId.get('agents')?.leaves.label, 'No, nessuna autorizzazione attiva');
});

test('ChatGPT collegato: uscita possibile solo con conferma del singolo invio', () => {
    const overview = deriveIntelligenceOverview({ ...allLocal, chatgpt: { kind: 'read', value: 'connected' } });
    assert.equal(overview.egress.kind, 'yes');
    assert.deepEqual(overview.egress.paths.map(path => path.id), ['chatgpt']);
    assert.equal(overview.counts.external, 1);
    const synthesis = overview.rows.find(row => row.id === 'document_synthesis');
    assert.deepEqual(synthesis?.leaves, { kind: 'conditional', label: 'Solo se confermi l’invio' });
    assert.equal(synthesis?.whoDetail, 'oppure ChatGPT, se lo scegli');
    assert.equal(overview.rows.find(row => row.id === 'patient_insight')?.leaves.kind, 'no');
});

test('mandato con invio: l’assistente è un’uscita fino alla scadenza più lontana', () => {
    const value = [mandate({ expiresAt: NOW + HOUR }), mandate({ expiresAt: NOW + 3 * HOUR }), mandate({ revokedAt: NOW - HOUR, expiresAt: NOW + 9 * HOUR })];
    const overview = deriveIntelligenceOverview({ ...allLocal, mandates: { kind: 'read', value } });
    assert.equal(overview.egress.kind, 'yes');
    const agents = overview.egress.paths.find(path => path.id === 'agents');
    assert.equal(agents?.label, '2 assistenti collegati');
    assert.equal(agents?.expiresAt, NOW + 3 * HOUR);
    const row = overview.rows.find(entry => entry.id === 'agents');
    assert.deepEqual(row?.status, { kind: 'mandates', active: 2, latestExpiry: NOW + 3 * HOUR });
    assert.equal(row?.leaves.label, 'Sì, l’autorizzazione lo consente');
    assert.equal(overview.counts.external, 1);
});

test('mandato senza invio, scaduto o revocato non è un’uscita', () => {
    for (const value of [[mandate({ allowsClinicalEgress: false })], [mandate({ expiresAt: NOW })], [mandate({ revokedAt: NOW - 1 })]]) {
        assert.deepEqual(deriveEgressAnswer({ ...allLocal, mandates: { kind: 'read', value } }), { kind: 'no', paths: [] });
    }
    const local = deriveIntelligenceOverview({ ...allLocal, mandates: { kind: 'read', value: [mandate({ provider: 'local', allowsClinicalEgress: false })] } });
    assert.equal(local.counts.external, 0);
    assert.equal(local.rows.find(row => row.id === 'agents')?.leaves.label, 'No, l’autorizzazione non consente invii');
});

test('home-base attiva: iPhone e iPad in rete locale sono un’uscita dal Mac', () => {
    const answer = deriveEgressAnswer({ ...allLocal, network: { kind: 'read', value: 'network-home-base' } });
    assert.equal(answer.kind, 'yes');
    assert.deepEqual(answer.paths.map(path => path.id), ['home_base']);
});

test('una funzione del registro con uscita dichiarata non passa mai per «No»', () => {
    const cloud = { ...fabric, capabilities: fabric.capabilities.map(capability => capability.id === 'patient_insight'
        ? { ...capability, egressProfile: { id: 'cloud_authorized_redacted', version: capability.egressProfile.version, egress: 'redacted_explicit_consent' } }
        : capability) } as typeof fabric;
    const overview = deriveIntelligenceOverview({ ...allLocal, fabric: { kind: 'read', value: cloud } });
    assert.deepEqual(overview.egress.paths.map(path => path.id), ['fabric']);
    assert.equal(overview.rows.find(row => row.id === 'patient_insight')?.leaves.kind, 'conditional');
    assert.equal(deriveEgressAnswer({ ...allLocal, fabric: { kind: 'read', value: { ...fabric, egressGateOpen: true } as unknown as typeof fabric } }).kind, 'yes');
});

test('una lettura fallita rende la risposta «Non letto» e nomina la lettura', () => {
    for (const name of EGRESS_READINGS) {
        const answer = deriveEgressAnswer({ ...allLocal, [name]: { kind: 'unread' } });
        assert.equal(answer.kind, 'unread', name);
        assert.deepEqual(answer.kind === 'unread' ? answer.unread : null, [name]);
    }
    const partial = deriveEgressAnswer({ ...allLocal, network: { kind: 'unread' }, chatgpt: { kind: 'read', value: 'connected' } });
    assert.equal(partial.kind, 'unread');
    assert.deepEqual(partial.paths.map(path => path.id), ['chatgpt']);
});

test('letture fallite: righe e conteggi dicono «Non letto», mai No', () => {
    const overview = deriveIntelligenceOverview({ ...allLocal, fabric: { kind: 'unread' }, mandates: { kind: 'unread' }, preferences: { kind: 'unread' }, chatgpt: { kind: 'unread' } });
    assert.equal(overview.counts.fixedRules, null);
    assert.equal(overview.counts.external, null);
    assert.equal(overview.fixedRules, null);
    for (const id of ['patient_insight', 'document_synthesis', 'smart_import', 'agents'] as const) {
        const row = overview.rows.find(entry => entry.id === id);
        assert.equal(row?.leaves.kind, 'unread', id);
        assert.deepEqual(row?.status, { kind: 'unread' }, id);
    }
    const onlyChatgpt = deriveIntelligenceOverview({ ...allLocal, chatgpt: { kind: 'unread' } });
    assert.equal(onlyChatgpt.rows.find(row => row.id === 'document_synthesis')?.leaves.kind, 'unread');
});

test('proprietà: «No» richiede tutte e cinque le letture riuscite e nessun percorso aperto', () => {
    const reading = <T>(value: fc.Arbitrary<T>) => fc.oneof(fc.constant({ kind: 'unread' } as const), value.map(v => ({ kind: 'read', value: v } as const)));
    fc.assert(fc.property(
        reading(fc.constant(fabric)),
        reading(fc.array(fc.record({ provider: fc.constantFrom('openai', 'anthropic', 'local'), allowsClinicalEgress: fc.boolean(),
            expiresAt: fc.integer({ min: NOW - 5 * HOUR, max: NOW + 5 * HOUR }), revokedAt: fc.constantFrom(null, NOW - HOUR) }), { maxLength: 4 })),
        reading(fc.constantFrom('local-only', 'network-home-base')),
        reading(fc.constantFrom('unavailable', 'disconnected', 'connected', 'error')),
        reading(fc.record({ enabledProviders: fc.integer({ min: 0, max: 2 }), patientEgressEnabled: fc.boolean() })),
        (fabricReading, mandates, network, chatgpt, providers) => {
            const readings = { ...allLocal, fabric: fabricReading, mandates, network, chatgpt, providers } as IntelligenceReadings;
            const answer = deriveEgressAnswer(readings);
            if (answer.kind !== 'no') return;
            assert.ok(EGRESS_READINGS.every(name => readings[name].kind === 'read'));
            assert.notEqual(network.kind === 'read' && network.value, 'network-home-base');
            assert.notEqual(chatgpt.kind === 'read' && chatgpt.value, 'connected');
            assert.notEqual(providers.kind === 'read' && providers.value.patientEgressEnabled, true);
            if (mandates.kind === 'read') assert.ok(!mandates.value.some(entry => entry.allowsClinicalEgress && entry.revokedAt === null && entry.expiresAt > NOW));
        },
    ), { numRuns: 300 });
});

const reader = (oneOff: unknown, registered: unknown) => async (url: string) => {
    if (url === '/api/agent-mandates') return oneOff;
    if (url === '/api/agent-mandates/registrations') return registered;
    throw new Error(url);
};
const registration = (overrides: Record<string, unknown> = {}) => ({ id: 'agent-x', name: 'Assistente', lastRenewalAt: NOW - HOUR, revokedAt: null, currentMandate: mandate(), ...overrides });

test('un assistente registrato con il mandato rinnovato conta come invio autorizzato anche senza mandati singoli', async () => {
    const mandates = await readSendingAuthorizations(reader([], [registration()]));
    assert.deepEqual(mandates, [mandate()]);
    const overview = deriveIntelligenceOverview({ ...allLocal, mandates: { kind: 'read', value: mandates } });
    assert.equal(overview.egress.kind, 'yes');
    assert.deepEqual(overview.egress.paths.map(path => path.id), ['agents']);
    assert.equal(overview.counts.external, 1);
    assert.deepEqual(overview.rows.find(row => row.id === 'agents')?.status, { kind: 'mandates', active: 1, latestExpiry: NOW + 4 * HOUR });
});

test('gli assistenti revocati o mai rinnovati non aggiungono mandati; quelli rinnovati si sommano ai mandati singoli', async () => {
    assert.deepEqual(await readSendingAuthorizations(reader([], [registration({ revokedAt: NOW - HOUR }), registration({ currentMandate: null })])), []);
    const oneOff = mandate({ provider: 'anthropic', allowsClinicalEgress: false });
    assert.deepEqual(await readSendingAuthorizations(reader([{ ...oneOff, id: 'x', operations: [] }], [registration()])), [oneOff, mandate()]);
});

test('se l’elenco degli assistenti registrati non si legge, la lettura dei mandati è incompleta e la risposta resta Non letto', async () => {
    const refused = async (url: string) => { if (url === '/api/agent-mandates/registrations') throw new Error('refused'); return []; };
    await assert.rejects(readSendingAuthorizations(refused));
    for (const registered of [null, {}, [{ revokedAt: null }], [registration({ currentMandate: { ...mandate(), provider: 'other' } })]]) {
        await assert.rejects(readSendingAuthorizations(reader([], registered)));
    }
    assert.equal(deriveIntelligenceOverview({ ...allLocal, mandates: { kind: 'unread' } }).egress.kind, 'unread');
});

test('i confini validano le letture', async () => {
    assert.deepEqual(await readSendingAuthorizations(reader([{ ...mandate(), id: 'x', operations: [] }], [])), [mandate()]);
    for (const value of [null, {}, [{ provider: 'other', allowsClinicalEgress: true, expiresAt: 1, revokedAt: null }], [{ ...mandate(), expiresAt: '1' }]]) {
        await assert.rejects(readSendingAuthorizations(reader(value, [])));
    }
    assert.equal(parseNetworkOperatingMode({ session: { operatingMode: 'network-home-base' } }), 'network-home-base');
    for (const value of [null, {}, { session: {} }, { session: { operatingMode: 'cloud' } }]) assert.throws(() => parseNetworkOperatingMode(value));
});

test('le modifiche in attesa confrontano proposta e configurazione letta', () => {
    assert.equal(pendingSwitches(preferences(true), null).size, 0);
    const proposed = preferences(true);
    const changed = { ...proposed, functions: proposed.functions.map(row => row.id === 'smart_import' || row.id === 'treatment_reasoning' ? { ...row, enabled: false } : row) };
    assert.deepEqual([...pendingSwitches(preferences(true), changed)], [['smart_import', false]]);
});

const providerStatus = (enabled: boolean, declared: boolean, documents: string, patientDocuments: boolean) => ({
    controllerDeclaration: declared ? { legalBasis: 'x' } : null,
    functions: [{ documents, providers: [{ enabled, patientDocuments }, { enabled: false, patientDocuments }] }],
});

test('con OpenAI o Anthropic accesi e la dichiarazione registrata la panoramica dice che oggi esce solo un documento di prova', () => {
    const summary = parseProviderEgressSummary(providerStatus(true, true, 'synthetic_only', false));
    assert.deepEqual(summary, { enabledProviders: 1, patientEgressEnabled: false });
    const overview = deriveIntelligenceOverview({ ...allLocal, providers: { kind: 'read', value: summary } });
    assert.deepEqual(overview.egress, { kind: 'no', paths: [] });
    assert.equal(overview.providerTrial, true);
    assert.equal(overview.counts.external, 1);
    assert.equal(deriveIntelligenceOverview(allLocal).providerTrial, false);
    assert.equal(deriveIntelligenceOverview({ ...allLocal, providers: { kind: 'unread' } }).counts.external, null);
});

test('OpenAI e Anthropic compaiono fra le uscite dei pazienti solo con documenti dei pazienti ammessi, funzione accesa e dichiarazione', () => {
    const cases = [providerStatus(true, false, 'patient', true), providerStatus(false, true, 'patient', true),
        providerStatus(true, true, 'synthetic_only', true), providerStatus(true, true, 'patient', false), providerStatus(true, true, 'patient', true)];
    assert.deepEqual(cases.map(value => parseProviderEgressSummary(value).patientEgressEnabled), [false, false, false, false, true]);
    const summary = parseProviderEgressSummary(providerStatus(true, true, 'patient', true));
    const overview = deriveIntelligenceOverview({ ...allLocal, providers: { kind: 'read', value: summary } });
    assert.equal(overview.egress.kind, 'yes');
    assert.deepEqual(overview.egress.paths.map(path => path.id), ['providers']);
    assert.equal(overview.providerTrial, false);
    assert.throws(() => parseProviderEgressSummary(null));
    assert.throws(() => parseProviderEgressSummary({ functions: [null] }));
});

test('una scelta da riconfermare non conta come servizio esterno in uso né come uscita dei pazienti', () => {
    const remembered = { ...providerStatus(false, false, 'patient', true),
        pending: { revision: 'sha256_ricordata', controllerDeclaration: { legalBasis: 'x' }, providers: ['openai', 'anthropic'] } };
    const summary = parseProviderEgressSummary(remembered);
    assert.deepEqual(summary, { enabledProviders: 0, patientEgressEnabled: false });
    const overview = deriveIntelligenceOverview({ ...allLocal, providers: { kind: 'read', value: summary } });
    assert.deepEqual(overview.egress, { kind: 'no', paths: [] });
    assert.equal(overview.providerTrial, false);
    assert.equal(overview.counts.external, 0);
});
