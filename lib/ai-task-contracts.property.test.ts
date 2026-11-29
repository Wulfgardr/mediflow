import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    AI_TASK_EXTRACTION_SCHEMA_VERSION,
    isEnvelopeUsable,
    parseDocumentSynthesisExtractionResponse,
    parsePatientInsightExtractionResponse,
    parseSmartImportExtractionResponse,
} from './ai-task-contracts.ts';

const DEFAULT_SEED = 2026112971;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 60);

const safeTextArb = fc
    .array(fc.constantFrom('a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'l', 'm', 'n', 'o', 'p', 'r', 's', 't', ' '), { minLength: 4, maxLength: 24 })
    .map((chars) => chars.join('').trim() || 'nota sintetica');

test('property: fragment scan character visits remain linearly bounded on unclosed opener families', async (t) => {
    const mod = (await import('./ai-task-contracts.ts')) as {
        __testMeasureJsonFragmentScanWork?: (text: string) => { truncated: boolean; characterVisits: number };
    };
    if (typeof mod.__testMeasureJsonFragmentScanWork !== 'function') {
        t.skip('__testMeasureJsonFragmentScanWork not exported in this historical revision');
        return;
    }
    const measure = mod.__testMeasureJsonFragmentScanWork;
    fc.assert(
        fc.property(
            fc.constantFrom<'braces' | 'alternating' | 'unclosedString'>('braces', 'alternating', 'unclosedString'),
            fc.integer({ min: 512, max: 4096 }),
            (kind, count) => {
                const text = kind === 'braces'
                    ? '{'.repeat(count)
                    : kind === 'alternating'
                        ? '{['.repeat(Math.floor(count / 2))
                        : `{"${'{'.repeat(count)}text`;
                const measured = measure(text);
                assert.equal(measured.truncated, true);
                assert.ok(measured.characterVisits <= text.length * 3);
            },
        ),
        { seed: SEED, numRuns: 30, interruptAfterTimeLimit: 5000 },
    );
});

test('property: duplicate reserved task keys are rejected across all task parsers without legacy rescue', () => {
    fc.assert(
        fc.property(
            fc.constantFrom<'patient_insight' | 'smart_import' | 'document_synthesis'>('patient_insight', 'smart_import', 'document_synthesis'),
            fc.constantFrom('task', '\\u0074ask'),
            safeTextArb,
            (task, dupKey, summary) => {
                const raw = `{"schemaVersion":"${AI_TASK_EXTRACTION_SCHEMA_VERSION}","task":"${task}","${dupKey}":"${task}","summary":${JSON.stringify(summary)},"data":{}}`;
                if (task === 'patient_insight') {
                    const parsed = parsePatientInsightExtractionResponse(raw);
                    assert.equal(parsed.validTask, false);
                    assert.equal(isEnvelopeUsable(parsed), false);
                } else if (task === 'smart_import') {
                    const parsed = parseSmartImportExtractionResponse(raw);
                    assert.equal(parsed.validTask, false);
                    assert.equal(isEnvelopeUsable(parsed), false);
                } else {
                    const parsed = parseDocumentSynthesisExtractionResponse(raw, 'testo sintetico');
                    assert.equal(parsed.validTask, false);
                    assert.equal(isEnvelopeUsable(parsed), false);
                }
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: smart import degrades missing confidence to low and keeps envelope usability strict', () => {
    fc.assert(
        fc.property(
            fc.constantFrom('essential hypertension', 'type 2 diabetes', 'chronic bronchitis'),
            safeTextArb,
            (icdQuery, label) => {
                const payload = JSON.stringify({
                    schemaVersion: AI_TASK_EXTRACTION_SCHEMA_VERSION,
                    task: 'smart_import',
                    summary: label,
                    data: {
                        diagnoses: [
                            {
                                label,
                                icdQuery,
                                evidence: `Diagnosi ${label}`,
                            },
                        ],
                        therapies: [],
                        servicePrescriptions: [],
                    },
                });
                const parsed = parseSmartImportExtractionResponse(payload);
                assert.equal(parsed.validJson, true);
                assert.equal(parsed.validTask, true);
                assert.equal(parsed.value.data.diagnoses.length, 1);
                assert.equal(parsed.value.data.diagnoses[0].confidence, 'low');
                assert.equal(isEnvelopeUsable({ validJson: true, validTask: false }), false);
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: valid modern envelopes embedded in markdown fences are detected and parsed deterministically', async () => {
    const mod = (await import('./ai-task-contracts.ts')) as {
        detectModernEnvelopeEvidence?: (text: string) => string;
    };
    fc.assert(
        fc.property(
            safeTextArb,
            (fact) => {
                const inner = JSON.stringify({
                    schemaVersion: AI_TASK_EXTRACTION_SCHEMA_VERSION,
                    task: 'patient_insight',
                    summary: fact,
                    data: {
                        currentState: [`${fact} [S1]`],
                        alerts: [],
                        nextSteps: [],
                        gaps: [],
                    },
                });
                const wrapped = `Introduzione sintetica\n\`\`\`json\n${inner}\n\`\`\`\nChiusura`;
                if (typeof mod.detectModernEnvelopeEvidence === 'function') {
                    assert.equal(mod.detectModernEnvelopeEvidence(wrapped), 'present');
                }
                const first = parsePatientInsightExtractionResponse(wrapped);
                const second = parsePatientInsightExtractionResponse(wrapped);
                assert.equal(first.validTask, true);
                assert.deepEqual(first, second);
            },
        ),
        { seed: SEED + 3, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
