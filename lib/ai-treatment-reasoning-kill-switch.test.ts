import test from 'node:test';
import assert from 'node:assert/strict';
import { isAiTreatmentReasoningEnabledValue } from './ai-treatment-reasoning-kill-switch';

test('treatment reasoning kill switch is fail-closed', () => {
    assert.equal(isAiTreatmentReasoningEnabledValue(undefined), false);
    assert.equal(isAiTreatmentReasoningEnabledValue('disabled'), false);
    assert.equal(isAiTreatmentReasoningEnabledValue('enabled'), true);
});
