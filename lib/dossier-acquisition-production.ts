import 'server-only';

import { localDossierPrescriptionQualification } from './dossier-prescription-qualification';
import { dbServer } from './db-server';
import { createDossierAcquisitionWriter } from './dossier-acquisition-writer';
import { decideCdaAcquisition, dossierReview, type DossierAcquisitionDecision } from './domain/documents/dossier-acquisition';
import { decidePrescriptionAcquisition } from './domain/documents/dossier-acquisition-prescription';
import { evaluateDossierAdmission } from './domain/documents/dossier-admission';
import { extractDossierSourceBytes } from './domain/documents/dossier-extraction-host';

export const readVerifiedDossierSource: Parameters<typeof createDossierAcquisitionWriter>[1] = async ({ bytes, sha256, fileName, signal, patients, patientId }): Promise<DossierAcquisitionDecision> => {
        const extraction = await extractDossierSourceBytes(bytes, signal);
        const admission = evaluateDossierAdmission(extraction, sha256, fileName);
        if (admission.status === 'excluded') return { candidates: [], items: [{ itemId: 'document', status: 'excluded', reason: 'excluded_origin' }] };
        if (admission.status === 'blocked') {
            const reason = admission.code === 'admission_unavailable' ? 'origin_uncertain'
                : admission.code === 'source_changed' ? 'source_changed'
                    : admission.code === 'identity_conflict' || admission.code === 'separation_identity' ? 'identity_unverified' : 'multiple_subjects';
            return { candidates: [], items: [dossierReview(reason)] };
        }
        const identities = patients.map(({ id, firstName, lastName, taxCode, birthDate }) =>
            ({ id, firstName, lastName, taxCode, ...(birthDate ? { birthDate: birthDate.toISOString().slice(0, 10) } : {}) }));
        const evidence = { extraction, sha256, fileName, patients: identities, patientId };
        return decideCdaAcquisition(evidence) ?? decidePrescriptionAcquisition({ ...evidence, qualify: localDossierPrescriptionQualification(extraction.prescriptionProfiles) });
    };

export const dossierAcquisitionWriter = createDossierAcquisitionWriter(dbServer, readVerifiedDossierSource);
