import assert from 'node:assert/strict';
import test from 'node:test';
import type { DossierDocumentView } from '../lib/document-dossier-session.ts';
import type { DossierAcquisitionItem, DossierAcquisitionReceipt } from '../lib/dossier-acquisition-receipt.ts';
import { evaluateDossierCoverage, type DossierFact, type DossierRecord } from '../lib/domain/documents/dossier-import.ts';
import { cdaPassageId, type StructuredCda } from '../lib/domain/documents/pdf-cda-source.ts';
import { dossierFactVisible, dossierReviewCoverage, handledDossierSections } from './dossier-acquisition-coverage.ts';

const sourceSha256 = 'a'.repeat(64);
const attachmentSha256 = 'b'.repeat(64);
const sourceRef = 'c'.repeat(64);
const cda = { status: 'structured', sourceSha256, attachmentSha256,
    sections: [{ path: '/ClinicalDocument[1]/section[1]' }, { path: '/ClinicalDocument[1]/section[2]' }] } as unknown as StructuredCda;
const [first, second] = cda.sections.map(section => cdaPassageId(cda, section));

function fact(factId: string, origin: DossierFact['origin'], kind: DossierFact['kind'], sectionId: string | undefined, decision: DossierFact['decision']): DossierFact {
    return { factId, origin, kind, decision, negated: false, values: {},
        ...(sectionId ? { cdaEvidence: { sectionId, page: 1, stepId: 'passo', bounds: { x: 0, y: 0, width: 1, height: 1 } } } : {}) } as unknown as DossierFact;
}

function documentOf(facts: DossierFact[], withCda = false): DossierDocumentView {
    const record = {
        source: { sha256: sourceSha256, kind: 'pdf' }, ...(withCda ? { cda } : {}),
        identity: { taxCodes: [], status: 'matched', confirmedAt: 'x' },
        preservation: { state: 'verified', verifiedSourceRef: sourceRef, reusedExisting: false },
        extraction: { state: 'extracted', units: [], text: { location: 'inline', sha256: sourceSha256, chars: 0 } },
        facts, residualReview: { state: 'acknowledged', at: 'x' }, applied: [], pendingWrites: [],
    } as unknown as DossierRecord;
    return { record, textVerified: true, attachment: { id: 'allegato', patientId: 'scheda', currentness: { sourceRef, revision: 1, freshnessEpoch: 1 } },
        coverage: evaluateDossierCoverage(record, true, sourceRef) } as unknown as DossierDocumentView;
}

const receipt = (items: Partial<DossierAcquisitionItem>[]): DossierAcquisitionReceipt =>
    ({ patientId: 'scheda', attachmentId: 'allegato', sourceSha256, revision: 1, items }) as unknown as DossierAcquisitionReceipt;

test('a document-level outcome of a family without a qualified reader does not keep a reviewed document incomplete', () => {
    const document = documentOf([fact('voce', 'parser:document', 'diagnosis', undefined, 'rejected')]);
    assert.deepEqual(document.coverage, { complete: true, gaps: [] });
    for (const reason of ['profile_unqualified', 'no_readable_rows', 'map_unavailable', 'not_definitive', 'identity_unverified'] as const) {
        assert.equal(dossierReviewCoverage(document, receipt([{ itemId: 'document', status: 'review', reason }]), false).complete, true, reason);
    }
    for (const reason of ['source_changed', 'comparison_changed', 'write_failed'] as const) {
        assert.equal(dossierReviewCoverage(document, receipt([{ itemId: 'document', status: 'review', reason }]), false).complete, false, reason);
    }
    assert.equal(dossierReviewCoverage(document, receipt([{ itemId: 'prescription-row-1', status: 'review', reason: 'profile_unqualified' }]), false).complete, false);
    assert.equal(dossierReviewCoverage(document, receipt([{ itemId: 'voce', status: 'acquired', reason: 'record_created' }]), true).complete, false);
});

test('a model-only outcome follows the physician’s decision on its proposal', () => {
    const decided = documentOf([fact('modello', 'prepared', 'diagnosis', undefined, 'accepted')]);
    const model = receipt([{ itemId: 'modello', status: 'review', reason: 'model_only' }]);
    assert.equal(dossierReviewCoverage({ ...decided, coverage: { complete: true, gaps: [] } }, model, false).complete, true);
    const pending = documentOf([fact('modello', 'prepared', 'diagnosis', undefined, 'pending')]);
    assert.equal(dossierReviewCoverage(pending, model, false).complete, false);
    assert.equal(dossierReviewCoverage(documentOf([]), model, false).complete, false);
});

test('an acquired CDA section hides only its redundant narrative and keeps structured proposals in review', () => {
    const narrative = fact('narrativa', 'parser:cda', 'document_entry', first, 'pending');
    const observation = fact('misura', 'prepared', 'observation', first, 'pending');
    const other = fact('altra', 'parser:cda', 'document_entry', second, 'pending');
    const acquired = receipt([{ itemId: 'section-1', status: 'acquired', reason: 'record_created',
        source: { profile: 'cda2-document-v1', sourceSha256, passages: [], xml: { attachmentSha256, path: cda.sections[0].path } } }]);
    const document = documentOf([narrative, observation, other], true);
    const handled = handledDossierSections(document.record, acquired);
    assert.deepEqual([...handled], [first]);
    assert.deepEqual([narrative, observation, other].map(item => dossierFactVisible(item, handled)), [false, true, true]);
    const coverage = dossierReviewCoverage(document, acquired, false);
    assert.ok(coverage.gaps.includes('facts_pending'));
    assert.equal(coverage.complete, false);
    const onlyNarrative = documentOf([narrative], true);
    assert.deepEqual(dossierReviewCoverage(onlyNarrative, acquired, false), { complete: true, gaps: [] });
});
