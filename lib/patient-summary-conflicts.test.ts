import assert from 'node:assert/strict';
import test from 'node:test';
import { AGENT_DOSAGE_NOT_STATED, THERAPY_NOT_RECENT } from './agent-visit-review-labels';
import type { Therapy } from './db';
import { documentProvenance } from './patient-summary-provenance';
import { documentConflicts } from './patient-summary-conflicts';
import type { DocumentFactView, DocumentProvenance, SummaryDocumentSource } from './patient-summary-provenance';

const day = new Date('2026-11-01T12:00:00Z');
const stored: Therapy = { id: 'terapia', patientId: 'paziente-sintetico', drugName: 'Ramipril', atc: 'C09AA05', dosage: '5 mg 1 cp al mattino', status: 'active', startDate: day, createdAt: day, version: 1 };
function disagreement(values: Record<string, string>, dosage = stored.dosage) {
    const source: SummaryDocumentSource = { kind: 'document', attachmentId: 'documento', name: 'sintetico.pdf', page: 1, step: null };
    const fact: DocumentFactView = { factId: 'fatto', kind: 'therapy', decision: 'pending', negated: false, recordId: null, source,
        values: { atc: 'C09AA05', status: 'active', dosage: '5 mg 1 cp al mattino', ...values } };
    const document: DocumentProvenance = { attachmentId: 'documento', name: source.name, arrivedAt: day, documentDate: day, classification: null,
        readable: true, dossier: true, derived: [], facts: [fact], pendingFacts: 1 };
    return documentConflicts({ ...documentProvenance('paziente-sintetico', []), documents: new Map([['documento', document]]) }, [{ ...stored, dosage }], []).map(({ documentText }) => documentText);
}

test('la stessa dose scritta in modo diverso, o non indicata, non è un disaccordo', () => {
    for (const dosage of ['5mg 1 cp al mattino', ' 5 MG  1 cp al mattino ', AGENT_DOSAGE_NOT_STATED, '']) assert.deepEqual(disagreement({ dosage }), [], dosage);
    for (const dosage of ['10 mg 1 cp al mattino', '5 mcg 1 cp al mattino', '5 mg 2 cp al mattino']) assert.deepEqual(disagreement({ dosage }), [dosage]);
});

test('il punto delle migliaia e la virgola decimale non si confondono', () => {
    for (const [left, right] of [['1.000 mg', '1000 mg'], ['2.500 mg', '2500mg'], ['2,5 mg', '2.5 mg'], ['0,125 mg', '0.125 mg']] as const) assert.deepEqual(disagreement({ dosage: left }, right), [], left);
    for (const [left, right] of [['2.500 mg', '2,500 mg'], ['1.000 mg', '1,000 mg'], ['1.250 mg', '1,25 mg'], ['1 500 mg', '1500 mg'], ['2 500 mg', '2.500 mg']] as const) assert.deepEqual(disagreement({ dosage: left }, right), [left]);
});

test('uno stato dedotto dall’età del documento non viene attribuito al documento', () => {
    for (const temporality of [THERAPY_NOT_RECENT, `dal 2020; ${THERAPY_NOT_RECENT}`]) {
        assert.deepEqual(disagreement({ status: 'completed', temporality }), []);
        assert.deepEqual(disagreement({ status: 'completed', temporality, dosage: '10 mg' }), ['10 mg']);
    }
    for (const temporality of ['', 'dal 2020']) assert.deepEqual(disagreement({ status: 'completed', temporality }), ['conclusa']);
    assert.deepEqual(disagreement({ status: 'suspended' }), ['sospesa']);
});
