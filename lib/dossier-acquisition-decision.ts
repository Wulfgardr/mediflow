import 'server-only';

import { localDossierPrescriptionQualification } from './dossier-prescription-qualification';
import { decideCdaAcquisition, dossierReview, type AcquisitionPatient, type DossierAcquisitionDecision } from './domain/documents/dossier-acquisition';
import { decidePrescriptionAcquisition } from './domain/documents/dossier-acquisition-prescription';
import { evaluateDossierAdmission } from './domain/documents/dossier-admission';
import type { DossierHostExtraction } from './domain/documents/dossier-import';

export function decideVerifiedDossierSource(input: {
    extraction: DossierHostExtraction; sha256: string; fileName: string; patients: readonly AcquisitionPatient[]; patientId: string;
}): DossierAcquisitionDecision {
    const { extraction, sha256, fileName } = input;
    const admission = evaluateDossierAdmission(extraction, sha256, fileName);
    if (admission.status === 'excluded') return { candidates: [], items: [{ itemId: 'document', status: 'excluded', reason: 'excluded_origin' }] };
    if (admission.status === 'blocked') {
        const reason = admission.code === 'admission_unavailable' ? 'origin_uncertain'
            : admission.code === 'source_changed' ? 'source_changed'
                : admission.code === 'identity_conflict' || admission.code === 'separation_identity' ? 'identity_unverified' : 'multiple_subjects';
        return { candidates: [], items: [dossierReview(reason)] };
    }
    const decision = decideCdaAcquisition(input) ?? decidePrescriptionAcquisition({
        ...input, qualify: localDossierPrescriptionQualification(extraction.prescriptionProfiles),
    });
    if (admission.status === 'admitted') return decision;
    return { candidates: [], items: [dossierReview('identity_unverified'), ...decision.items.filter(item => item.itemId !== 'document'),
        ...decision.candidates.map(candidate => dossierReview('identity_unverified', candidate.itemId, candidate.source))] };
}
