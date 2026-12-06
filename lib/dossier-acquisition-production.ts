import 'server-only';

import { dbServer } from './db-server';
import { decideVerifiedDossierSource } from './dossier-acquisition-decision';
import { createDossierAcquisitionWriter } from './dossier-acquisition-writer';
import { extractDossierSourceBytes } from './domain/documents/dossier-extraction-host';

export const dossierAcquisitionWriter = createDossierAcquisitionWriter(dbServer, async ({ bytes, sha256, fileName, signal, patients, patientId }) => {
    const extraction = await extractDossierSourceBytes(bytes, signal);
    const identities = patients.map(({ id, firstName, lastName, taxCode, birthDate }) =>
        ({ id, firstName, lastName, taxCode, ...(birthDate ? { birthDate: birthDate.toISOString().slice(0, 10) } : {}) }));
    return decideVerifiedDossierSource({ extraction, sha256, fileName, patients: identities, patientId });
});
