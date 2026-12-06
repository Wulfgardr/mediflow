import 'server-only';

import { dbServer } from './db-server';
import { createDossierAcquisitionWriter } from './dossier-acquisition-writer';
import { decideCdaAcquisition, dossierReview } from './domain/documents/dossier-acquisition';
import { extractDossierSourceBytes } from './domain/documents/dossier-extraction-host';

export const dossierAcquisitionWriter = createDossierAcquisitionWriter(dbServer, async ({ bytes, sha256, fileName, signal, patients, patientId }) => {
    const extraction = await extractDossierSourceBytes(bytes, signal);
    const identities = patients.map(({ id, firstName, lastName, taxCode, birthDate }) =>
        ({ id, firstName, lastName, taxCode, ...(birthDate ? { birthDate: birthDate.toISOString().slice(0, 10) } : {}) }));
    return decideCdaAcquisition({ extraction, sha256, fileName, patients: identities, patientId })
        ?? { candidates: [], items: [dossierReview('profile_unqualified')] };
});
