import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const root = new URL('../../../', import.meta.url);
const source = (path: string) => readFileSync(new URL(path, root), 'utf8');

test('patient sheet excludes generative Patient Insight while production service stays read-only', () => {
    const page = source('app/patients/[id]/modules/page.tsx');
    const production = source('lib/ai-providers/fabric/patient-insight-authenticated-preview-production.ts');

    assert.doesNotMatch(page, /ai-patient-insight|PatientClinicalSupport|PatientProposalsSummary|ai-summary-service|regeneratePatientSummary/u);
    assert.match(production, /AI_PATIENT_INSIGHT_KILL_SWITCH_KEY/u);
    assert.doesNotMatch(production, /update\(|insert\(|delete\(|aiSummary/u);
});
