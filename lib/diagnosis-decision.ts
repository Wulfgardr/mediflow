import { attestationSchema } from './clinical-attestation';
import { z } from 'zod';
import type { ClinicalEntry, Diagnosis, Patient } from './db';
import { embedded, WHO_EMBEDDED_BINDING } from './reference-data/icd11-embedded-contract';
import { decisionId, decisionPrefix, selection, visitCommitSchema, type VisitCommit } from './visit-commit-contract';
import { assessment } from './visit-assessment';

const original = z.object({ attestation: attestationSchema.optional(), code: z.string(), system: z.string(), description: z.string().refine(text => Boolean(text.trim())), sourceEntryId: z.string().optional() });
const payload = z.object({
    original, interpretation: z.string().trim().min(1).max(2048).optional(), mode: assessment.shape.mode,
    previous: z.string().nullable(), adopted: selection.extend({ reference: embedded }).nullable(),
});
type Decision = NonNullable<VisitCommit['decision']>;
type Diary = Pick<ClinicalEntry, 'id' | 'patientId' | 'metadata' | 'deletedAt' | 'date' | 'recordedBy'>;
export function diagnosisHistory(patientId: string, diagnosisId: string, entries: readonly Diary[]) {
    const rows = entries.filter(e => e.patientId === patientId && e.id.startsWith(decisionPrefix(diagnosisId))).sort((a, b) => a.id < b.id ? -1 : 1);
    const history = rows.map(({ id, metadata, date, recordedBy, deletedAt }, index) => {
        const data = payload.parse(metadata);
        const previous = index ? rows.at(index - 1)?.id : null;
        const attempt = z.uuid().parse(id.split('.').at(-1));
        const command = { confirmed: true, diagnosisId, previous: data.previous, selection: data.adopted } as const;
        if (deletedAt || data.previous !== previous || decisionId(command, index, attempt) !== id
            || data.adopted?.datasetSnapshotId !== data.adopted?.reference.datasetSnapshotId) throw new Error('Storia diagnostica incompleta');
        return { ...data, id, date, recordedBy };
    });
    if (history.some(item => JSON.stringify(item.original) !== JSON.stringify(history.at(0)?.original))) throw new Error('Formulazione originale incoerente');
    return { history, active: history.at(-1)?.adopted ?? null };
}

export async function prepareDiagnosisDecision(patient: Pick<Patient, 'id' | 'diagnoses' | 'version'>, row: Diagnosis, entries: readonly Diary[],
    input: Pick<Decision, 'confirmed' | 'selection'> & { ambulatoryId: string; interpretation?: string; mode: z.infer<typeof assessment.shape.mode> },
    seal: (value: unknown) => Promise<string>): Promise<VisitCommit> {
    const diagnoses = patient.diagnoses;
    if (!diagnoses?.includes(row) || (row.id && diagnoses.filter(item => item.id === row.id).length !== 1)) throw new Error('Diagnosi non presente nella scheda');
    const diagnosisId = row.id ?? crypto.randomUUID();
    const { history } = diagnosisHistory(patient.id, diagnosisId, entries);
    const previous = history.at(-1)?.id ?? null;
    const choice = input.selection;
    if (!choice && !history.at(-1)?.adopted) throw new Error('Nessuna codifica da revocare');
    const adopted = choice && { ...choice, reference: { bindingId: WHO_EMBEDDED_BINDING, language: 'en', releaseId: '2026-01', datasetSnapshotId: choice.datasetSnapshotId } };
    const data = payload.parse({ previous, original: history.at(0)?.original ?? row, adopted, mode: input.mode, interpretation: input.interpretation });
    const content = [data.original.description, data.original.system, data.original.code, data.interpretation,
        choice ? 'ICD-11 2026-01 · ' + choice.code + ' · ' + choice.description : 'Codifica revocata'].filter(Boolean).join(' · ');
    return visitCommitSchema.parse({ entryAttempt: crypto.randomUUID(), patientId: patient.id, expectedVersion: patient.version, ambulatoryId: input.ambulatoryId,
        decision: { confirmed: input.confirmed, diagnosisId, previous, selection: choice }, items: [],
        profile: row.id ? {} : { diagnoses: await seal(diagnoses.map(item => item === row ? { ...row, id: diagnosisId } : item)) },
        entry: { type: 'note', date: new Date().toISOString(), title: await seal('Valutazione diagnostica'),
            content: await seal(content.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')), metadata: await seal(data) } });
}
