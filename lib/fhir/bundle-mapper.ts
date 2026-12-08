import { Bundle } from 'fhir/r4';
import { toFhirFullUrl } from './id';
import { toFhirPatient } from './patient-adapter';
import {
    toFhirCondition,
    toFhirEncounter,
    toFhirMedicationStatement,
    toFhirObservation,
    toFhirStructuredObservation,
} from './clinical-adapter';
import { readEncryptedList } from '../encrypted-list';
import { FhirExportPrecheckError } from './export-precheck-error';
import type { FhirBundleInput, FhirDiagnosisInput, FhirPatientInput } from './types';

type BundleResource = NonNullable<NonNullable<Bundle['entry']>[number]['resource']>;

export function readFhirDiagnoses(patient: FhirPatientInput): FhirDiagnosisInput[] {
    const diagnoses = readEncryptedList<FhirDiagnosisInput>(patient.diagnoses);
    if (!diagnoses) throw new FhirExportPrecheckError('UNREADABLE_DIAGNOSES', patient.id, 'diagnosis');
    return diagnoses;
}

export function buildFhirBundleFromRecords(input: FhirBundleInput): Bundle {
    const patientResource = toFhirPatient(input.patient, input.generatedAt);
    const patientReference = toFhirFullUrl(patientResource.resourceType, patientResource.id!);
    const bundle: Bundle = {
        resourceType: "Bundle",
        type: "collection",
        timestamp: new Date(input.generatedAt).toISOString(),
        entry: []
    };

    const append = (resource: BundleResource) => bundle.entry?.push({
        fullUrl: toFhirFullUrl(resource.resourceType, resource.id!),
        resource,
    });

    append(patientResource);

    readFhirDiagnoses(input.patient).forEach((diagnosis, index) => {
        append(toFhirCondition(diagnosis, patientReference, index + 1));
    });

    input.entries.forEach(entry => {
        if (entry.deletedAt) return;

        const encounter = toFhirEncounter(entry, patientReference);
        if (encounter) append(encounter);

        const observation = toFhirObservation(entry, patientReference);
        if (observation) {
            append(observation);
        }
    });

    input.therapies.forEach(therapy => {
        append(toFhirMedicationStatement(therapy, patientReference));
    });

    input.observations.forEach(observation => {
        append(toFhirStructuredObservation(observation, patientReference));
    });

    return bundle;
}
