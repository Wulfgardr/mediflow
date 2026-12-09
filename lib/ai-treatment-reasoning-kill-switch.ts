import { isAiLaneEnabledValue } from './ai-lane-kill-switch';

export const AI_TREATMENT_REASONING_KILL_SWITCH_KEY = 'aiTreatmentReasoningKillSwitch';

export function isAiTreatmentReasoningEnabledValue(value: unknown): boolean {
    return isAiLaneEnabledValue(value);
}
