import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { fixtureSha256, fixtureStepMap } from '../../domain/documents/fixtures/dossier-step-entries-fixture.ts';
import { GENERATIVE_JSON_SCHEMAS } from '../generative-json-schemas.ts';
import type { AIChatOptions, ChatMessage } from '../provider.ts';
import { localProviderRegistry, type LocalProviderResolution } from '../registry.ts';
import { runDossierStepEntriesOperation, type DossierStepEntriesOperationOutcome } from './dossier-step-entries-operation.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/local-host-wire/dossier_step_entries');
const WRITE = process.env.MEDIFLOW_WRITE_FIXTURES !== undefined;
const DOCUMENT = 'referto-endocrinologia';

type Call = { messages: ChatMessage[]; maxTokens?: number; options?: AIChatOptions };

function hostResolution(reply: (call: Call) => Promise<string>, calls: Call[]): LocalProviderResolution {
    const resolution = localProviderRegistry.resolve({
        task: 'clinical',
        models: { clinical: 'synthetic-step-entries:1', reasoning: 'synthetic-reasoning:1' },
        endpoint: 'http://127.0.0.1:11434',
        chatTimeoutMs: 1_000,
    });
    resolution.adapter.chat = async (messages, _signal, maxTokens, options) => {
        const call = { messages, maxTokens, options };
        calls.push(call);
        return { content: await reply(call), stats: { latency: 0, tokensIn: 0, tokensOut: 0 } };
    };
    return resolution;
}

function fixture(name: string, value: unknown): void {
    const file = path.join(FIXTURES, `${name}.json`);
    const serialized = `${JSON.stringify(value, null, 2)}\n`;
    if (WRITE) {
        fs.mkdirSync(FIXTURES, { recursive: true });
        fs.writeFileSync(file, serialized);
    }
    assert.equal(serialized, fs.readFileSync(file, 'utf8'), `${name} non coincide con la fixture`);
}

const modelOutput = () => JSON.parse(fs.readFileSync(path.join(FIXTURES, 'model-output.json'), 'utf8')) as unknown;

async function run(reply: (call: Call) => Promise<string>, overrides: Partial<Parameters<typeof runDossierStepEntriesOperation>[1]> = {}, enabled = true) {
    const calls: Call[] = [];
    const outcome = await runDossierStepEntriesOperation({
        readLaneEnabled: () => enabled,
        hostResolution: () => hostResolution(reply, calls),
        clock: () => 0,
    }, {
        requestId: 'synthetic-request',
        currentSourceSha256: fixtureSha256(DOCUMENT),
        map: fixtureStepMap(DOCUMENT),
        documentType: 'Referto specialistico',
        verifiedDocumentDate: '2026-02-08',
        ...overrides,
    });
    return { outcome, calls };
}

function verified(outcome: DossierStepEntriesOperationOutcome) {
    assert.equal(outcome.kind, 'verified');
    return outcome as Extract<DossierStepEntriesOperationOutcome, { kind: 'verified' }>;
}

test('la capability risolve la venue locale, chiede lo schema del contratto e verifica la risposta', async () => {
    const { outcome, calls } = await run(async () => JSON.stringify(modelOutput()));
    const result = verified(outcome);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options?.responseFormat, 'dossier_step_entries');
    assert.equal(GENERATIVE_JSON_SCHEMAS.dossier_step_entries.additionalProperties, false);
    assert.match(String(calls[0].messages[0].content), /\[3\.2\] Con decorrenza 04\/02\/2026/u);
    assert.doesNotMatch(String(calls[0].messages[0].content), new RegExp(fixtureSha256(DOCUMENT), 'u'));
    assert.equal(result.receipt.schemaVersion, 'mediflow.ai.fabric-resolution.v1');
    assert.equal(result.receipt.capability, 'dossier_step_entries');
    assert.equal(result.receipt.venue, 'local_process');
    assert.equal(result.receipt.egressProfile.egress, 'none');
    assert.equal(result.receipt.fallbackCount, 0);
    assert.equal(result.provenance.schemaVersion, 'mediflow.ai.fabric-provenance.v1');
    assert.deepEqual(result.provenance.preprocessing, ['context_minimization', 'envelope_validation']);
    fixture('request', result.request);
    fixture('model-output', modelOutput());
    fixture('response-verified', {
        receipt: result.receipt,
        provenance: result.provenance,
        documentDate: result.verification.documentDate,
        counts: result.verification.counts,
        entries: result.verification.entries.map(({ index, outcome: entryOutcome, doubts, discard, steps }) => ({
            index, outcome: entryOutcome, doubts, discard, steps: steps.map((step) => step.id),
        })),
    });
    assert.deepEqual(result.verification.counts, { presentable: 3, presentableWithDoubts: 2, discarded: 2 });
});

test('una risposta fuori contratto non produce voci', async () => {
    for (const content of ['non json', '{"abstention":"none","documentDate":"","entries":[],"extra":1}',
        JSON.stringify({ abstention: 'no_clinical_facts', documentDate: '', entries: [{ kind: 'therapy' }] })]) {
        const { outcome } = await run(async () => content);
        assert.equal(outcome.kind, 'response_invalid');
    }
});

test('un errore del motore resta un errore tracciato', async () => {
    const { outcome } = await run(async () => { throw new Error('synthetic failure'); });
    assert.equal(outcome.kind, 'provider_failed');
    assert.equal('receipt' in outcome && outcome.receipt.capability, 'dossier_step_entries');
});

test('lane spenta, mappa non corrente e mappa indisponibile non chiamano il motore', async () => {
    const never = async () => { throw new Error('non deve essere chiamato'); };
    assert.equal((await run(never, {}, false)).outcome.kind, 'lane_disabled');
    const stale = await run(never, { map: fixtureStepMap(DOCUMENT, 1) });
    assert.deepEqual(stale.outcome, { kind: 'abstained', reason: 'map_not_current' });
    const unavailable = await run(never, { map: { schemaVersion: 1, sourceSha256: fixtureSha256(DOCUMENT), kind: 'unavailable', reason: 'unreadable' } });
    assert.deepEqual(unavailable.outcome, { kind: 'abstained', reason: 'map_unavailable' });
    assert.equal(stale.calls.length + unavailable.calls.length, 0);
});

test('l’astensione esplicita del modello non produce voci', async () => {
    const { outcome } = await run(async () => JSON.stringify({ abstention: 'multiple_patients', documentDate: '', entries: [] }));
    const result = verified(outcome);
    assert.equal(result.verification.abstention, 'multiple_patients');
    assert.deepEqual(result.verification.entries, []);
});
