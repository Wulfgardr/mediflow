import type { Checkup, ClinicalEntry, Observation, Patient, ServicePrescription, Therapy } from '../../db';
import { projectPatientSummary, type PatientSummaryInput } from '../../patient-summary';
import { serializePatientSummaryContext, type SummaryContext } from '../../patient-summary-context';
import { buildPatientSummarySynthesisRequest, type PatientSummarySynthesisRequest } from '../../patient-summary-synthesis-contract';
import { patientSummarySourceSignature } from '../../patient-summary-signature';
import { projectVisitReference } from '../../patient-therapy-changes';

const P = 'paziente-sintetico-sintesi';
const day = (value: number) => new Date(Date.UTC(2026, 3, value, 9));

export type SynthesisFixtureVariant = 'base' | 'dose_changed';

function input(variant: SynthesisFixtureVariant): PatientSummaryInput {
    const readAt = day(28);
    const entries: ClinicalEntry[] = [{
        id: 'visita-sintetica', patientId: P, type: 'visit', title: 'Visita', content: 'Testo sintetico', date: day(2), createdAt: day(2), updatedAt: day(2),
    }];
    const patient: Pick<Patient, 'id' | 'allergies' | 'diagnoses'> = {
        id: P, allergies: undefined,
        diagnoses: [{ id: 'diagnosi-scompenso', code: 'I50.9', description: 'Scompenso cardiaco', system: 'ICD-10', date: day(1) }],
    };
    const therapy = (id: string, drugName: string, dosage: string): Therapy => ({
        id, patientId: P, drugName, dosage, status: 'active', startDate: day(1), createdAt: day(1), version: 1,
    });
    const observation = (id: string, display: string, code: string, value: number, unitCode: string, created: number, fields: Partial<Observation> = {}): Observation => ({
        id, patientId: P, codeSystem: 'LOINC', code, display, unitSystem: 'UCUM', unitCode, value, observedAt: day(created), createdAt: day(created), ...fields,
    });
    const checkup: Checkup = { id: 'controllo-cardiologico', patientId: P, date: day(30), title: 'Ambulatorio scompenso, ore 10:30', status: 'pending', createdAt: day(3) };
    const prescription: ServicePrescription = {
        id: 'eco-prenotato', patientId: P, prescribedAt: day(6), status: 'booked', category: 'imaging', serviceName: 'Ecocardiogramma transtoracico', source: 'manual', version: 1, createdAt: day(6),
    };
    return {
        patient, readAt, reference: projectVisitReference(P, entries, readAt), entries,
        therapies: [
            therapy('terapia-ramipril', 'Ramipril 5 mg', '5 mg 1 cp/die'),
            therapy('terapia-furosemide', 'Furosemide 25 mg', variant === 'dose_changed' ? '25 mg al mattino e alle 14' : '25 mg 1 cp al mattino'),
        ],
        observations: [
            observation('creatinina-9', 'Creatinina sierica', '2160-0', 1.2, 'mg/dL', 9, { refLow: '0.7', refHigh: '1.2' }),
            observation('potassio-9', 'Potassio sierico', '2823-3', 5.8, 'mmol/L', 9, { refLow: '3.5', refHigh: '5.1' }),
        ],
        checkups: [checkup], attachments: [], servicePrescriptions: [prescription], servicePrescriptionItems: [],
    };
}

export function synthesisFixtureContext(variant: SynthesisFixtureVariant = 'base'): SummaryContext {
    return serializePatientSummaryContext(projectPatientSummary(input(variant)));
}

export function synthesisFixtureSignature(variant: SynthesisFixtureVariant = 'base'): string {
    return patientSummarySourceSignature(synthesisFixtureContext(variant));
}

export function synthesisFixtureRequest(variant: SynthesisFixtureVariant = 'base'): PatientSummarySynthesisRequest {
    const context = synthesisFixtureContext(variant);
    const built = buildPatientSummarySynthesisRequest(context, { sourceSignature: patientSummarySourceSignature(context), moment: 'chart_opening' });
    if (built.kind !== 'request') throw new Error('Fixture del riepilogo senza righe.');
    return built.request;
}
