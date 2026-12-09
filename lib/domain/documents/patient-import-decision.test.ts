import test from 'node:test';
import assert from 'node:assert/strict';
import {
    applyPatientImportDecision,
    buildPatientImportDecision,
    PATIENT_IMPORT_DECISION_SCHEMA_VERSION,
} from './patient-import-decision';
import type { PatientDocumentReviewDraft } from './patient-document-review';

test('patient import decision splits structured writes from note-only carryover', () => {
    const sourceLabel = 'Estrazione ibrida';
    const draft: PatientDocumentReviewDraft = {
        source: 'hybrid',
        confidence: 0.93,
        sourceLabel,
        fields: [
            { key: 'firstName', label: 'Nome', value: 'Xfreetxt', included: true, kind: 'text', sourceLabel },
            { key: 'lastName', label: 'Cognome', value: 'Ztestdoc', included: true, kind: 'text', sourceLabel },
            { key: 'notes', label: 'Note', value: 'TAC addome con mdc tra circa 2-3 settimane', included: true, kind: 'textarea', sourceLabel },
        ],
        diagnoses: [
            {
                id: 'diagnosis-0',
                code: '5A11',
                description: 'Type 2 diabetes mellitus',
                system: 'ICD-11',
                confidence: 'high',
                evidence: 'Diabete mellito tipo 2',
                included: true,
            },
        ],
        medications: [
            {
                id: 'therapy-0',
                drugName: 'HUMALOG',
                dosage: '4 U ai pasti principali',
                activePrinciple: 'INSULINA LISPRO',
                aic: '033637416',
                atc: 'A10AB04',
                confidence: 'high',
                therapyState: 'active',
                matchType: 'catalog',
                evidence: 'Humalog 4 U ai pasti principali',
                included: true,
                sourceLabel,
            },
            {
                id: 'therapy-1',
                drugName: 'Nutridrink',
                dosage: '1 al di',
                confidence: 'medium',
                therapyState: 'uncertain',
                matchType: 'manual',
                blockedReason: 'Prodotto nutrizionale senza match AIFA forte.',
                evidence: 'Nutridrink 1 al di',
                included: true,
                sourceLabel,
            },
        ],
    };

    const decision = buildPatientImportDecision(draft, {
        target: {
            action: 'create_new_patient',
            rationale: 'Nuova anagrafica da review documentale.',
        },
        generatedAt: new Date('2026-04-14T10:00:00.000Z'),
    });

    assert.equal(decision.schemaVersion, PATIENT_IMPORT_DECISION_SCHEMA_VERSION);
    assert.equal(decision.summary.structuredDiagnosisCount, 1);
    assert.equal(decision.summary.structuredTherapyCount, 1);
    assert.equal(decision.summary.noteOnlyTherapyCount, 1);
    assert.equal(
        decision.therapyDecisions.find((therapy) => therapy.drugName === 'HUMALOG')?.action,
        'persist_structured',
    );
    assert.equal(
        decision.therapyDecisions.find((therapy) => therapy.drugName === 'Nutridrink')?.action,
        'append_note',
    );

    const defaults = applyPatientImportDecision(decision);
    assert.equal(defaults.firstName, 'Xfreetxt');
    assert.equal(defaults.diagnoses?.length, 1);
    assert.equal(defaults.therapies?.length, 1);
    assert.match(defaults.notes || '', /TAC addome/i);
    assert.match(defaults.notes || '', /Terapie documentali da riconciliare manualmente/i);
    assert.match(defaults.notes || '', /Nutridrink/i);
});

test('structured therapy requires inclusion, active state and a nonblank name and dose for every match type', () => {
    const draft: PatientDocumentReviewDraft = { source: 'hybrid', confidence: 1, sourceLabel: 'Documento sintetico', fields: [], diagnoses: [], medications: [] };
    const target = { action: 'create_new_patient', rationale: 'Sintetico' } as const;
    for (const included of [false, true])
        for (const therapyState of ['active', 'inactive', 'uncertain', 'transition'] as const)
            for (const drugName of ['  ', ' Terapia sintetica '])
                for (const dosage of ['  ', ' Dose sintetica '])
                    for (const matchType of ['none', 'manual', 'catalog'] as const) {
                        const medication = { id: 'synthetic', sourceLabel: 'Documento sintetico', included, therapyState, drugName, dosage, matchType };
                        const decision = buildPatientImportDecision({ ...draft, medications: [medication] }, { target });
                        const expected = Boolean(included && therapyState === 'active' && drugName.trim() && dosage.trim());
                        assert.equal(decision.therapyDecisions[0].action === 'persist_structured', expected, JSON.stringify(medication));
                        assert.equal(applyPatientImportDecision(decision).therapies?.length ?? 0, Number(expected), JSON.stringify(medication));
                    }
});
