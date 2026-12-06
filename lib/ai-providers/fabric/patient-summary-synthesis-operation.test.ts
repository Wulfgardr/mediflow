import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { synthesisFixtureContext, synthesisFixtureSignature } from '../../fixtures/patient-summary-synthesis/patient-summary-synthesis-fixture.ts';
import { GENERATIVE_JSON_SCHEMAS } from '../generative-json-schemas.ts';
import type { AIChatOptions, ChatMessage } from '../provider.ts';
import { localProviderRegistry, type LocalProviderResolution } from '../registry.ts';
import { runPatientSummarySynthesisOperation, type PatientSummarySynthesisOperationOutcome } from './patient-summary-synthesis-operation.ts';

const FIXTURES = path.join(path.dirname(fileURLToPath(import.meta.url)), '../../fixtures/local-host-wire/patient_summary_synthesis');
const WRITE = process.env.MEDIFLOW_WRITE_FIXTURES !== undefined;

type Call = { messages: ChatMessage[]; maxTokens?: number; options?: AIChatOptions };

function hostResolution(reply: (call: Call) => Promise<string>, calls: Call[]): LocalProviderResolution {
    const resolution = localProviderRegistry.resolve({
        task: 'clinical',
        models: { clinical: 'synthetic-summary-synthesis:1', reasoning: 'synthetic-reasoning:1' },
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

async function run(
    reply: (call: Call) => Promise<string>,
    overrides: Partial<Parameters<typeof runPatientSummarySynthesisOperation>[1]> = {},
    options: { enabled?: boolean; current?: string } = {},
) {
    const calls: Call[] = [];
    const outcome = await runPatientSummarySynthesisOperation({
        readLaneEnabled: () => options.enabled ?? true,
        hostResolution: () => hostResolution(reply, calls),
        currentSignature: () => options.current ?? synthesisFixtureSignature(),
        clock: () => 0,
    }, {
        requestId: 'synthetic-request',
        context: synthesisFixtureContext(),
        sourceSignature: synthesisFixtureSignature(),
        moment: 'chart_opening',
        ...overrides,
    });
    return { outcome, calls };
}

function verified(outcome: PatientSummarySynthesisOperationOutcome) {
    assert.equal(outcome.kind, 'verified');
    return outcome as Extract<PatientSummarySynthesisOperationOutcome, { kind: 'verified' }>;
}

test('la capability risolve la venue locale, chiede lo schema del contratto e verifica ogni frase', async () => {
    const { outcome, calls } = await run(async () => JSON.stringify(modelOutput()));
    const result = verified(outcome);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].options?.responseFormat, 'patient_summary_synthesis');
    assert.equal(GENERATIVE_JSON_SCHEMAS.patient_summary_synthesis.additionalProperties, false);
    const prompt = String(calls[0].messages[0].content);
    assert.match(prompt, /\[10\] Manca: Allergie non registrate/u);
    assert.doesNotMatch(prompt, new RegExp(synthesisFixtureSignature(), 'u'));
    assert.doesNotMatch(prompt, /paziente-sintetico-sintesi/u);
    assert.equal(result.receipt.capability, 'patient_summary_synthesis');
    assert.equal(result.receipt.venue, 'local_process');
    assert.equal(result.receipt.egressProfile.egress, 'none');
    assert.equal(result.receipt.fallbackCount, 0);
    assert.equal(result.provenance.schemaVersion, 'mediflow.ai.fabric-provenance.v1');
    fixture('request', result.request);
    fixture('model-output', modelOutput());
    fixture('response-verified', {
        receipt: result.receipt,
        provenance: result.provenance,
        sourceSignature: result.verification.sourceSignature,
        status: result.verification.status,
        counts: result.verification.counts,
        sentences: result.verification.sentences.map(({ index, lines, outcome: sentenceOutcome, discard }) => ({ index, lines, outcome: sentenceOutcome, discard })),
        declaredMissing: result.verification.declaredMissing,
    });
    assert.deepEqual(result.verification.counts, { shown: 4, discarded: 2 });
    assert.deepEqual(result.verification.sentences.flatMap(sentence => sentence.discard ? [sentence.discard.code] : []), ['absence_as_negative', 'number_not_in_lines']);
});

test('un riepilogo cambiato durante la scrittura rende superato tutto il testo', async () => {
    const { outcome } = await run(async () => JSON.stringify(modelOutput()), {}, { current: synthesisFixtureSignature('dose_changed') });
    const result = verified(outcome);
    assert.equal(result.verification.status, 'stale');
    assert.equal(result.verification.counts.shown, 0);
});

test('una risposta fuori contratto non produce frasi', async () => {
    for (const content of ['non json', '{"abstention":"none","sentences":[],"declaredMissing":[],"extra":1}',
        JSON.stringify({ abstention: 'nothing_to_summarize', sentences: [{ text: 'x', lines: [1] }], declaredMissing: [] })]) {
        const { outcome } = await run(async () => content);
        assert.equal(outcome.kind, 'response_invalid');
    }
});

test('un errore del motore resta un errore tracciato', async () => {
    const { outcome } = await run(async () => { throw new Error('synthetic failure'); });
    assert.equal(outcome.kind, 'provider_failed');
    assert.equal('receipt' in outcome && outcome.receipt.capability, 'patient_summary_synthesis');
});

test('lane spenta e riepilogo senza righe non chiamano il motore', async () => {
    const never = async () => { throw new Error('non deve essere chiamato'); };
    const disabled = await run(never, {}, { enabled: false });
    assert.equal(disabled.outcome.kind, 'lane_disabled');
    const empty = await run(never, { context: { ...synthesisFixtureContext(), lines: [] } });
    assert.deepEqual(empty.outcome, { kind: 'abstained', reason: 'no_lines' });
    assert.equal(disabled.calls.length + empty.calls.length, 0);
});

test('l’astensione esplicita del modello non produce frasi', async () => {
    const { outcome } = await run(async () => JSON.stringify({ abstention: 'nothing_to_summarize', sentences: [], declaredMissing: [] }));
    const result = verified(outcome);
    assert.equal(result.verification.abstention, 'nothing_to_summarize');
    assert.deepEqual(result.verification.sentences, []);
});
