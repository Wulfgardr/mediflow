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
    pendingSwitches,
    readChatGptPermission, readSendingAuthorizations,
    type ChatGptPermission,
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

const openAi = (...functions: ChatGptPermission['functions']): ChatGptPermission => ({ revision, enabled: functions.length > 0, functions });

const allLocal: IntelligenceReadings = {
    fabric: { kind: 'read', value: fabric },
    mandates: { kind: 'read', value: [] },
    network: { kind: 'read', value: 'local-only' },
    chatgpt: { kind: 'read', value: openAi() },
    preferences: { kind: 'read', value: preferences(true) },
    now: NOW,
};

const mandate = (overrides: Partial<MandateSummary> = {}): MandateSummary => ({
    provider: 'openai', operations: ['visita.apri'], allowsClinicalEgress: true, expiresAt: NOW + 4 * HOUR, revokedAt: null, ...overrides,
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

test('ChatGPT abilitato per una sola funzione richiede conferma del singolo invio', () => {
    const overview = deriveIntelligenceOverview({ ...allLocal, chatgpt: { kind: 'read', value: openAi('document_synthesis') } });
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
    assert.equal(agents?.label, 'Agenti per le visite');
    assert.equal(agents?.expiresAt, NOW + 3 * HOUR);
    const row = overview.rows.find(entry => entry.id === 'agents');
    assert.deepEqual(row?.status, { kind: 'mandates', active: 2, latestExpiry: NOW + 3 * HOUR });
    assert.equal(row?.leaves.label, 'Secondo il mandato');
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
    const partial = deriveEgressAnswer({ ...allLocal, network: { kind: 'unread' }, chatgpt: { kind: 'read', value: openAi('document_synthesis') } });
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

test('proprietà: «No» richiede tutte e quattro le letture riuscite e nessun percorso aperto', () => {
    const reading = <T>(value: fc.Arbitrary<T>) => fc.oneof(fc.constant({ kind: 'unread' } as const), value.map(v => ({ kind: 'read', value: v } as const)));
    fc.assert(fc.property(
        reading(fc.constant(fabric)),
        reading(fc.array(fc.record({ operations: fc.constant(['visita.apri']), provider: fc.constantFrom('openai', 'anthropic', 'local'), allowsClinicalEgress: fc.boolean(),
            expiresAt: fc.integer({ min: NOW - 5 * HOUR, max: NOW + 5 * HOUR }), revokedAt: fc.constantFrom(null, NOW - HOUR) }), { maxLength: 4 })),
        reading(fc.constantFrom('local-only', 'network-home-base')),
        reading(fc.constantFrom(openAi(), openAi('patient_insight'), openAi('smart_import', 'document_synthesis'))),
        (fabricReading, mandates, network, chatgpt) => {
            const readings = { ...allLocal, fabric: fabricReading, mandates, network, chatgpt } as IntelligenceReadings;
            const answer = deriveEgressAnswer(readings);
            if (answer.kind !== 'no') return;
            assert.ok(EGRESS_READINGS.every(name => readings[name].kind === 'read'));
            assert.notEqual(network.kind === 'read' && network.value, 'network-home-base');
            assert.ok(chatgpt.kind === 'read' && chatgpt.value.functions.length === 0);
            if (mandates.kind === 'read') assert.ok(!mandates.value.some(entry => entry.allowsClinicalEgress && entry.revokedAt === null && entry.expiresAt > NOW));
        },
    ), { numRuns: 300 });
});

test('la sola lettura delle autorizzazioni accetta solo i dati necessari e identifica la singola app', async () => {
    const codex = mandate({ operations: ['chat.codex'] });
    const claude = mandate({ provider: 'anthropic', operations: ['chat.claude'], expiresAt: NOW + HOUR });
    const reads: string[] = [];
    const value = await readSendingAuthorizations(async url => { reads.push(url); return [codex, claude, mandate()]; });
    assert.deepEqual(reads, ['/api/agent-mandates/registrations?view=permissions']);
    assert.deepEqual(value, [codex, claude, mandate()]);
    const readings = { ...allLocal, mandates: { kind: 'read', value } } as const;
    const overview = deriveIntelligenceOverview(readings);
    assert.equal(overview.egress.kind, 'yes');
    assert.deepEqual(overview.egress.paths.map(path => path.id), ['claude_desktop', 'chatgpt_codex_local', 'agents']);
    assert.equal(overview.counts.external, 3);
    assert.deepEqual(deriveEgressAnswer({ ...readings, now: NOW + HOUR }).paths.map(path => path.id), ['chatgpt_codex_local', 'agents']);
    assert.equal(deriveEgressAnswer({ ...readings, now: NOW + HOUR * 4 }).kind, 'no');
    for (const path of overview.egress.paths.slice(0, 2)) {
        assert.match(path.when, /anteprima/u);
        assert.doesNotMatch(path.when, /invio di documenti/u);
    }
});

test('ogni funzione usa l’impostazione effettiva di OpenAI e il proprio interruttore', () => {
    const available = { schema: 'mediflow.chatgpt-ordinary-settings.v1', revision, enabled: true, retention: 'chatgpt_service_terms_apply',
        preferences: Object.fromEntries(preferences(true).functions.map(({ id }) => [id, { use: 'local', model: null, effort: null }])),
        lanes: { patient_insight: 'enabled', document_synthesis: 'disabled', smart_import: '1', treatment_reasoning: 'enabled' } };
    assert.deepEqual(readChatGptPermission({ ...available, enabled: false }), { revision, enabled: false, functions: [] });
    assert.deepEqual(readChatGptPermission({ ...available, lanes: {} }), { revision, enabled: true, functions: [] });
    assert.throws(() => readChatGptPermission({ state: 'connected' }));
    const selected = readChatGptPermission(available);
    assert.deepEqual(selected, { revision, enabled: true, functions: ['patient_insight', 'smart_import'] });
    const overview = deriveIntelligenceOverview({ ...allLocal, chatgpt: { kind: 'read', value: selected } });
    assert.deepEqual(overview.rows.filter(row => row.leaves.kind === 'conditional').map(row => row.id), selected.functions);
});

test('non si dichiara assenza di permessi se la vista dei mandati è incompleta', async () => {
    await assert.rejects(readSendingAuthorizations(async () => { throw new Error('refused'); }));
    for (const invalid of [null, {}, [{ ...mandate(), provider: 'other' }], [{ ...mandate(), id: 'x' }],
        [mandate({ operations: [] })], [mandate({ operations: ['chat.claude', 'chat.claude'] })], [{ ...mandate(), expiresAt: '1' }]]) {
        await assert.rejects(readSendingAuthorizations(async () => invalid));
    }
    assert.equal(deriveIntelligenceOverview({ ...allLocal, mandates: { kind: 'unread' } }).egress.kind, 'unread');
    assert.equal(parseNetworkOperatingMode({ session: { operatingMode: 'network-home-base' } }), 'network-home-base');
    for (const value of [null, {}, { session: {} }, { session: { operatingMode: 'cloud' } }]) assert.throws(() => parseNetworkOperatingMode(value));
});

test('le modifiche in attesa confrontano proposta e configurazione letta', () => {
    assert.equal(pendingSwitches(preferences(true), null).size, 0);
    const proposed = preferences(true);
    const changed = { ...proposed, functions: proposed.functions.map(row => row.id === 'smart_import' || row.id === 'treatment_reasoning' ? { ...row, enabled: false } : row) };
    assert.deepEqual([...pendingSwitches(preferences(true), changed)], [['smart_import', false]]);
});
