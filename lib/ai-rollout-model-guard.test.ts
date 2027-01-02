import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
    collectAiRolloutLocalControlGuards,
    collectAiRolloutModelGuards,
    type AiRolloutGuardPayload,
} from './ai-rollout-model-guard.ts';

test('collectAiRolloutModelGuards reports hold verdict for the selected model', () => {
    const payload: AiRolloutGuardPayload = {
        lanes: [{
            lane: 'clinical_entities',
            available: true,
            report: {
                status: 'hold',
                selectedModel: 'gemma4:e4b',
                blockers: [{ id: 'smart-import', message: 'therapyStateRecall 0.7 < 0.95' }],
            },
        }],
    };

    const guards = collectAiRolloutModelGuards(payload, [
        { roleId: 'clinical', roleLabel: 'Radiologo & Clinico', model: 'gemma4:e4b' },
        { roleId: 'reasoning', roleLabel: 'Internista (Reasoning)', model: 'qwen3.5:35b-a3b' },
    ]);

    assert.equal(guards.length, 1);
    assert.equal(guards[0]?.model, 'gemma4:e4b');
    assert.equal(guards[0]?.status, 'hold');
    assert.deepEqual(guards[0]?.roles, ['Radiologo & Clinico']);
    assert.deepEqual(guards[0]?.lanes, ['Clinical Entities']);
    assert.match(guards[0]?.blockerMessages.join(' | ') || '', /therapyStateRecall 0.7 < 0.95/);
});

test('collectAiRolloutModelGuards aggregates roles and promotes rollback-required severity', () => {
    const payload: AiRolloutGuardPayload = {
        lanes: [
            {
                lane: 'clinical_entities',
                available: true,
                report: {
                    status: 'hold',
                    selectedModel: 'gemma4:e4b',
                    blockers: [{ message: 'Clinical entities still under review.' }],
                },
            },
            {
                lane: 'smart_import',
                available: true,
                report: {
                    status: 'rollback-required',
                    selectedModel: 'gemma4:e4b',
                    blockers: [{ message: 'forbiddenLeakRate 0.2 > 0.05' }],
                },
            },
        ],
    };

    const guards = collectAiRolloutModelGuards(payload, [
        { roleId: 'clinical', roleLabel: 'Radiologo & Clinico', model: 'gemma4:e4b' },
        { roleId: 'reasoning', roleLabel: 'Internista (Reasoning)', model: 'gemma4:e4b' },
    ]);

    assert.equal(guards.length, 1);
    assert.equal(guards[0]?.status, 'rollback-required');
    assert.deepEqual(guards[0]?.roles, ['Radiologo & Clinico', 'Internista (Reasoning)']);
    assert.deepEqual(guards[0]?.lanes, ['Clinical Entities', 'Smart Import']);
    assert.equal(guards[0]?.blockerMessages.length, 2);
});

test('collectAiRolloutModelGuards ignores missing artifacts, shadow-ready artifacts, or unrelated selections', () => {
    const payload: AiRolloutGuardPayload = {
        lanes: [
            {
                lane: 'smart_import',
                available: false,
                report: null,
            },
            {
                lane: 'patient_insight',
                available: true,
                report: {
                    status: 'shadow-ready',
                    selectedModel: 'qwen3.5:35b-a3b',
                    blockers: [],
                },
            },
            {
                lane: 'redaction',
                available: false,
                report: null,
            },
        ],
    };

    const guards = collectAiRolloutModelGuards(payload, [
        { roleId: 'clinical', roleLabel: 'Radiologo & Clinico', model: 'gemma4:e4b' },
    ]);

    assert.deepEqual(guards, []);
});

test('rollout model guards expose only active model-selection roles and controls', () => {
    const source = fs.readFileSync(new URL('./ai-rollout-model-guard.ts', import.meta.url), 'utf8');
    assert.doesNotMatch(source, /\| 'ocr'|\bocr:\s*\[/u);
});

test('collectAiRolloutLocalControlGuards reports disabled productized lanes for the clinical selector only', () => {
    const payload: AiRolloutGuardPayload = {
        lanes: [],
        localControls: [
            { lane: 'patient_insight', label: 'Patient Insight', state: 'disabled' },
            { lane: 'smart_import', label: 'Smart Import', state: 'enabled' },
            { lane: 'document_synthesis', label: 'Document Synthesis', state: 'disabled' },
        ],
    };

    const guards = collectAiRolloutLocalControlGuards(payload, [
        { roleId: 'clinical', roleLabel: 'Radiologo & Clinico', model: 'qwen3.5:35b-a3b' },
        { roleId: 'reasoning', roleLabel: 'Internista (Reasoning)', model: 'qwen3.5:35b-a3b' },
    ]);

    assert.equal(guards.length, 2);
    assert.deepEqual(guards.map((guard) => guard.label), ['Document Synthesis', 'Patient Insight']);
    assert.deepEqual(guards.map((guard) => guard.roles), [
        ['Radiologo & Clinico'],
        ['Radiologo & Clinico'],
    ]);
});

test('un modello segnalato si riconosce anche quando manca solo :latest', () => {
    const payload = (selectedModel: string): AiRolloutGuardPayload => ({ lanes: [{ lane: 'patient_insight', available: true, report: { status: 'hold', selectedModel } }] });
    for (const [reported, chosen] of [['synthetic', 'synthetic:latest'], ['synthetic:latest', ' synthetic ']] as const) {
        const guards = collectAiRolloutModelGuards(payload(reported), [{ roleId: 'clinical', roleLabel: 'Clinico', model: chosen }]);
        assert.deepEqual(guards.map(({ model, status }) => [model, status]), [[chosen.trim(), 'hold']]);
    }
    assert.deepEqual(collectAiRolloutModelGuards(payload('synthetic:8b'), [{ roleId: 'clinical', roleLabel: 'Clinico', model: 'synthetic' }]), []);
});
