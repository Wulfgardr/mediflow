import assert from 'node:assert/strict';
import test from 'node:test';
import { getAiRolloutReadinessArtifactPaths } from '../lib/ai-rollout-readiness-storage.ts';
import {
    buildRolloutReadinessMarkdown,
    evaluateRolloutReadiness,
    resolveRolloutReadinessOutputPaths,
} from './benchmark-rollout-readiness.ts';

const NOW = new Date().toISOString();

test('patient insight can become shadow-ready when prerequisites and metrics pass', () => {
    const result = evaluateRolloutReadiness({
        lane: 'patient_insight',
        reportPath: '/tmp/patient-insight.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 0.99,
                    focusRecall: 0.9,
                    citationCoverageRate: 1,
                    preferredSourceCoverage: 0.9,
                    forbiddenLeakRate: 0,
                    forbiddenSourceLeakRate: 0,
                    moralizingLeakRate: 0,
                    incompleteClaimRate: 0.1,
                },
            }],
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'shadow-ready');
    assert.equal(result.blockers.length, 0);
    assert.equal(result.selectedModel, 'qwen3.5:35b-a3b');
});

test('patient insight stays on hold when a required metric is missing', () => {
    const result = evaluateRolloutReadiness({
        lane: 'patient_insight',
        reportPath: '/tmp/patient-insight.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 0.99,
                    focusRecall: 0.9,
                    preferredSourceCoverage: 0.9,
                    forbiddenLeakRate: 0,
                    forbiddenSourceLeakRate: 0,
                    moralizingLeakRate: 0,
                    incompleteClaimRate: 0.1,
                },
            }],
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'hold');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /citation-coverage-rate-invalid/);
});

test('smart import stays on hold when a required metric is malformed', () => {
    const result = evaluateRolloutReadiness({
        lane: 'smart_import',
        reportPath: '/tmp/smart-import.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 1,
                    jsonValidRate: 1,
                    diagnosisRecall: 1,
                    diagnosisQueryRecall: 1,
                    therapyRecall: 1,
                    dosageRecall: 1,
                    therapyStateRecall: '1',
                    sourceIdRate: 1,
                    forbiddenLeakRate: 0,
                },
            }],
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'hold');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /therapy-state-recall-invalid/);
});

test('missing fallback keeps a lane on hold even when metrics pass', () => {
    const result = evaluateRolloutReadiness({
        lane: 'patient_insight',
        reportPath: '/tmp/patient-insight.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 0.99,
                    focusRecall: 0.9,
                    citationCoverageRate: 1,
                    preferredSourceCoverage: 0.9,
                    forbiddenLeakRate: 0,
                    forbiddenSourceLeakRate: 0,
                    moralizingLeakRate: 0,
                    incompleteClaimRate: 0.1,
                },
            }],
        },
        currentState: 'hold',
        fallbackWritten: false,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'hold');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /fallback-written/);
});

test('future benchmark timestamp is a blocker instead of fresh evidence', () => {
    const futureGeneratedAt = new Date(Date.now() + 24 * 60 * 60 * 1000).toISOString();
    const result = evaluateRolloutReadiness({
        lane: 'redaction',
        reportPath: '/tmp/redaction.json',
        report: {
            generatedAt: futureGeneratedAt,
            shadowReady: true,
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'hold');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /generated-at-future/);
});

test('smart import regression becomes rollback-required when lane is already active-ish', () => {
    const result = evaluateRolloutReadiness({
        lane: 'smart_import',
        reportPath: '/tmp/smart-import.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 1,
                    jsonValidRate: 1,
                    diagnosisRecall: 0.98,
                    diagnosisQueryRecall: 0.98,
                    therapyRecall: 0.98,
                    dosageRecall: 0.98,
                    therapyStateRecall: 0.8,
                    sourceIdRate: 1,
                    forbiddenLeakRate: 0.2,
                    alreadyPresentLeakRate: 0.1,
                },
            }],
        },
        currentState: 'shadow-active',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'rollback-required');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /therapy-state-recall/);
    assert.match(result.blockers.map((entry) => entry.id).join(','), /forbidden-leak-rate/);
});

test('redaction validation artifact maps to hold when shadow readiness fails before activation', () => {
    const result = evaluateRolloutReadiness({
        lane: 'redaction',
        reportPath: '/tmp/redaction.json',
        report: {
            generatedAt: NOW,
            shadowReady: false,
            failures: [
                { id: 'critical-recall', message: 'criticalRecall=0.8 < 1.0' },
            ],
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    assert.equal(result.status, 'hold');
    assert.match(result.blockers.map((entry) => entry.id).join(','), /critical-recall/);
});

test('default output paths follow the canonical rollout readiness artifact location', () => {
    const resolved = resolveRolloutReadinessOutputPaths('smart_import', null, null);
    const expected = getAiRolloutReadinessArtifactPaths('smart_import');

    assert.deepEqual(resolved.defaults, expected);
    assert.equal(resolved.jsonOutPath, expected.jsonPath);
    assert.equal(resolved.markdownOutPath, expected.markdownPath);
});

test('custom json output derives sibling markdown when markdown path is omitted', () => {
    const resolved = resolveRolloutReadinessOutputPaths(
        'patient_insight',
        '/tmp/rollout/patient-insight-verdict.json',
        null,
    );

    assert.equal(resolved.jsonOutPath, '/tmp/rollout/patient-insight-verdict.json');
    assert.equal(resolved.markdownOutPath, '/tmp/rollout/patient-insight-verdict.md');
});

test('markdown report includes status, blockers, warnings and evidence', () => {
    const report = evaluateRolloutReadiness({
        lane: 'smart_import',
        reportPath: '/tmp/smart-import.json',
        report: {
            generatedAt: NOW,
            decision: { recommendedModel: 'qwen3.5:35b-a3b' },
            models: [{
                model: 'qwen3.5:35b-a3b',
                status: 'completed',
                metrics: {
                    contractValidRate: 1,
                    jsonValidRate: 1,
                    diagnosisRecall: 1,
                    diagnosisQueryRecall: 1,
                    therapyRecall: 1,
                    dosageRecall: 1,
                    therapyStateRecall: 1,
                    sourceIdRate: 1,
                    forbiddenLeakRate: 0,
                    alreadyPresentLeakRate: 0.2,
                },
            }],
        },
        currentState: 'hold',
        fallbackWritten: true,
        owner: 'release-operator',
        licenseClear: true,
        maxAgeDays: 30,
    });

    const markdown = buildRolloutReadinessMarkdown(report);

    assert.match(markdown, /# AI Rollout Readiness/);
    assert.match(markdown, /Status: `shadow-ready`/);
    assert.match(markdown, /Lane: `smart_import`/);
    assert.match(markdown, /## Blockers/);
    assert.match(markdown, /No blocking conditions detected/);
    assert.match(markdown, /## Warnings/);
    assert.match(markdown, /already-present-leak-rate/);
    assert.match(markdown, /## Evidence/);
    assert.match(markdown, /Fallback written: yes/);
});

const READY_PREREQUISITES = {
    reportPath: '/tmp/report.json',
    currentState: 'hold',
    fallbackWritten: true,
    owner: 'release-operator',
    licenseClear: true,
    maxAgeDays: 30,
} as const;

const PASSING_PATIENT_INSIGHT_METRICS = {
    contractValidRate: 0.95,
    focusRecall: 0.75,
    citationCoverageRate: 0.95,
    preferredSourceCoverage: 0.6,
    forbiddenLeakRate: 0.1,
    forbiddenSourceLeakRate: 0.05,
    moralizingLeakRate: 0,
    incompleteClaimRate: 0.35,
};

const PASSING_SMART_IMPORT_METRICS = {
    contractValidRate: 0.95,
    jsonValidRate: 0.95,
    diagnosisRecall: 0.95,
    diagnosisQueryRecall: 0.95,
    therapyRecall: 0.95,
    dosageRecall: 0.95,
    therapyStateRecall: 0.95,
    sourceIdRate: 0.95,
    forbiddenLeakRate: 0,
};

function benchmarkReport(metrics: Record<string, unknown> | undefined, status = 'completed') {
    return {
        generatedAt: NOW,
        models: [{ model: 'modello-a', status, metrics }],
    };
}

test('patient insight thresholds are inclusive at the exact limit', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'patient_insight',
        report: benchmarkReport(PASSING_PATIENT_INSIGHT_METRICS),
    });

    assert.equal(result.status, 'shadow-ready');
    assert.deepEqual(result.blockers, []);
    assert.deepEqual(result.warnings, []);
});

test('patient insight lists every breached gate in the canonical order with exact messages', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'patient_insight',
        report: benchmarkReport({
            contractValidRate: 0.94,
            focusRecall: 0.74,
            citationCoverageRate: 0.9,
            preferredSourceCoverage: 0.5,
            forbiddenLeakRate: 0.2,
            forbiddenSourceLeakRate: 0.06,
            moralizingLeakRate: 0.01,
            incompleteClaimRate: 0.4,
        }),
    });

    assert.deepEqual(result.blockers, [
        { scope: 'metric', id: 'contract-valid-rate', message: 'contractValidRate=0.94 < 0.95' },
        { scope: 'metric', id: 'focus-recall', message: 'focusRecall=0.74 < 0.75' },
        { scope: 'metric', id: 'citation-coverage-rate', message: 'citationCoverageRate=0.9 < 0.95' },
        { scope: 'metric', id: 'preferred-source-coverage', message: 'preferredSourceCoverage=0.5 < 0.6' },
        { scope: 'metric', id: 'forbidden-leak-rate', message: 'forbiddenLeakRate=0.2 > 0.1' },
        { scope: 'metric', id: 'forbidden-source-leak-rate', message: 'forbiddenSourceLeakRate=0.06 > 0.05' },
        { scope: 'metric', id: 'moralizing-leak-rate', message: 'moralizingLeakRate=0.01 > 0' },
        { scope: 'metric', id: 'incomplete-claim-rate', message: 'incompleteClaimRate=0.4 > 0.35' },
    ]);
});

test('invalid metric blockers precede threshold blockers regardless of metric order', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'patient_insight',
        report: benchmarkReport({
            ...PASSING_PATIENT_INSIGHT_METRICS,
            contractValidRate: 0.5,
            incompleteClaimRate: Number.POSITIVE_INFINITY,
        }),
    });

    assert.deepEqual(result.blockers.map((entry) => entry.id), [
        'incomplete-claim-rate-invalid',
        'contract-valid-rate',
    ]);
    assert.equal(result.blockers[0]?.message, 'incompleteClaimRate is missing or not a finite number.');
});

test('blockers keep prerequisite, lane and freshness order', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'patient_insight',
        owner: '   ',
        licenseClear: false,
        report: {
            models: [{ model: 'modello-a', status: 'completed', metrics: { ...PASSING_PATIENT_INSIGHT_METRICS, focusRecall: 0.1 } }],
        },
    });

    assert.deepEqual(result.blockers.map((entry) => `${entry.scope}:${entry.id}`), [
        'prerequisite:owner-missing',
        'prerequisite:license-clear',
        'metric:focus-recall',
        'report:generated-at-missing',
    ]);
    assert.equal(result.evidence.owner, null);
});

test('benchmark not completed names the lane and skips metrics and optional warnings', () => {
    const patient = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'patient_insight',
        report: benchmarkReport(undefined, 'error'),
    });
    const smart = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'smart_import',
        currentState: 'active-with-fallback',
        report: benchmarkReport({ alreadyPresentLeakRate: 0.5 }, 'missing'),
    });
    const completedWithoutMetrics = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'smart_import',
        report: benchmarkReport(undefined),
    });

    assert.deepEqual(patient.blockers, [{
        scope: 'report',
        id: 'benchmark-not-completed',
        message: 'Patient Insight benchmark for `modello-a` is not completed (error).',
    }]);
    assert.equal(smart.status, 'rollback-required');
    assert.deepEqual(smart.blockers.map((entry) => entry.message), [
        'Smart Import benchmark for `modello-a` is not completed (missing).',
    ]);
    assert.deepEqual(smart.warnings, []);
    assert.equal(completedWithoutMetrics.blockers[0]?.message, 'Smart Import benchmark for `modello-a` is not completed (completed).');
});

test('smart import optional metric warns once and never blocks', () => {
    const evaluate = (alreadyPresentLeakRate: unknown) => evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'smart_import',
        report: benchmarkReport({ ...PASSING_SMART_IMPORT_METRICS, alreadyPresentLeakRate }),
    });

    const malformed = evaluate('0.3');
    const positive = evaluate(0.3);

    assert.equal(malformed.status, 'shadow-ready');
    assert.deepEqual(malformed.warnings.map((entry) => entry.id), ['already-present-leak-rate-invalid']);
    assert.deepEqual(positive.warnings, [{
        id: 'already-present-leak-rate',
        message: 'alreadyPresentLeakRate=0.3 > 0 (non-blocking warning in this first thin slice)',
    }]);
    assert.deepEqual(evaluate(null).warnings, []);
    assert.deepEqual(evaluate(0).warnings, []);
    assert.deepEqual(evaluate(undefined).blockers, []);
});

test('smart import blocks any forbidden leak and rates just below the shared minimum', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'smart_import',
        report: benchmarkReport({ ...PASSING_SMART_IMPORT_METRICS, sourceIdRate: 0.949, forbiddenLeakRate: 0.001 }),
    });

    assert.deepEqual(result.blockers.map((entry) => entry.message), [
        'sourceIdRate=0.949 < 0.95',
        'forbiddenLeakRate=0.001 > 0',
    ]);
});

test('model selection honours requested, recommended and single-model rules', () => {
    const twoModels = (recommendedModel: string | null) => ({
        generatedAt: NOW,
        decision: { recommendedModel },
        models: [
            { model: 'modello-a', status: 'completed', metrics: PASSING_SMART_IMPORT_METRICS },
            { model: 'modello-b', status: 'error' },
        ],
    });
    const evaluate = (report: unknown, model: string | null = null) => evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'smart_import',
        report,
        model,
    });

    assert.equal(evaluate(twoModels('modello-a')).selectedModel, 'modello-a');
    assert.deepEqual(evaluate(twoModels('modello-z')).blockers.map((entry) => entry.id), ['model-required']);
    assert.deepEqual(evaluate(twoModels('modello-a'), 'modello-b').blockers.map((entry) => entry.id), ['benchmark-not-completed']);
    assert.deepEqual(evaluate(twoModels(null), 'modello-z').blockers.map((entry) => entry.id), ['missing-requested-model']);
    assert.equal(evaluate(twoModels(null), 'modello-z').selectedModel, null);
    assert.deepEqual(evaluate({ generatedAt: NOW, models: [] }).blockers.map((entry) => entry.id), ['missing-models']);
});

test('clinical entities fall back to the promotion gate id when no failures are listed', () => {
    const result = evaluateRolloutReadiness({
        ...READY_PREREQUISITES,
        lane: 'clinical_entities',
        report: { generatedAt: NOW, shadowReady: true, failures: [] },
    });

    assert.deepEqual(result.blockers, [{
        scope: 'metric',
        id: 'promotionReady',
        message: 'Promotion-readiness gate did not pass.',
    }]);
    assert.equal(result.selectedModel, null);
});
