import { assessment, type VisitAssessment } from './visit-assessment';
import type { Patient } from './db';
import { WHO_EMBEDDED_BINDING } from './reference-data/icd11-embedded-contract';
import { isLockedDataPlaceholder } from './locked-field-guard';
import { prepareScaleSubmission } from './scale-submission';
import { visitCommitSchema, type VisitCommit, type VisitItem } from './visit-commit-contract';

type DraftItem = Exclude<VisitItem, { kind: 'prosthetic' | 'scale' }>
    | Omit<Extract<VisitItem, { kind: 'prosthetic' }>, 'description'>
    | Pick<Extract<VisitItem, { kind: 'scale' }>, 'id' | 'kind' | 'scaleId' | 'answers'>;
export type VisitDraft = Omit<VisitCommit, 'decision' | 'profile' | 'items' | 'entry'> & { assessment?: VisitAssessment; items: DraftItem[]; entry: Omit<VisitCommit['entry'], 'metadata' | 'attachments'> };
type Profile = Pick<Patient, 'id' | 'version' | 'diagnoses' | 'exemptions' | 'exemptionDetails'>;

function previous<T>(list: T[] | null | undefined): T[] {
    if (list == null) return [];
    if (!Array.isArray(list)) throw new Error('Profilo non leggibile');
    return list;
}

export async function prepareVisitCommit(draft: VisitDraft, patient: Profile, seal: (value: unknown) => Promise<string>): Promise<VisitCommit> {
    if ('decision' in draft || patient.id !== draft.patientId || patient.version !== draft.expectedVersion) throw new Error('Profilo cambiato');
    const sealText = (value: string) => {
        if (!value.trim() || isLockedDataPlaceholder(value.trim())) throw new Error('Campo non leggibile o vuoto');
        return seal(value);
    };
    const sourceEntryId = draft.entryAttempt;
    const items: VisitItem[] = [];
    const diagnoses = [];
    const grants = [];
    for (const item of draft.items) {
        switch (item.kind) {
            case 'diagnosis':
                diagnoses.push({ id: item.id, attestation: { status: 'reported', by: 'clinician' }, sourceEntryId, system: 'ICD-11', code: item.code, description: item.description,
                    date: draft.entry.date, canonicalUri: item.canonicalUri, reference: { bindingId: WHO_EMBEDDED_BINDING,
                        language: 'en', releaseId: '2026-01', datasetSnapshotId: item.datasetSnapshotId } });
                items.push(item);
                break;
            case 'exemption':
                grants.push({ id: item.id, sourceEntryId, code: item.code, description: item.description, startDate: item.startDate, catalogUpdatedAt: item.catalogUpdatedAt });
                items.push(item);
                break;
            case 'therapy':
                items.push({ ...item, motivation: item.motivation === undefined ? undefined : await sealText(item.motivation) });
                break;
            case 'prosthetic':
                items.push({ ...item, description: await sealText(item.catalogDescription), clinicalReason: await sealText(item.clinicalReason),
                    measures: item.measures === undefined ? undefined : await sealText(item.measures) });
                break;
            case 'scale': {
                const result = prepareScaleSubmission(item.scaleId, item.answers);
                items.push({ ...item, title: await sealText(result.title), content: await sealText(result.content), metadata: await seal(result.metadata) });
                break;
            }
            case 'checkup': {
                const { notes, ...rest } = item;
                items.push(notes === undefined ? rest : { ...rest, notes: await sealText(notes) });
                break;
            }
        }
    }
    const profile: VisitCommit['profile'] = {};
    if (diagnoses.length) profile.diagnoses = await seal([...previous(patient.diagnoses), ...diagnoses]);
    if (grants.length) {
        profile.exemptions = await seal([...new Set([...previous(patient.exemptions), ...grants.map(grant => grant.code)])]);
        profile.exemptionDetails = await seal([...previous(patient.exemptionDetails), ...grants]);
    }
    const { assessment: input, ...command } = draft;
    const evaluation = assessment.optional().parse(input);
    const provenanceItems = draft.items.filter(item => item.kind !== 'checkup').map(item => ({ ...item, sourceEntryId }));
    if (evaluation?.portals.some(portal => !provenanceItems.some(item => item.id === portal.itemId))) throw new Error('Voce della visita assente');
    return visitCommitSchema.parse({ ...command, items, profile,
        entry: { ...draft.entry, title: await sealText(draft.entry.title), content: await sealText(draft.entry.content),
            ...(draft.attachmentIds?.length ? { attachments: await seal(draft.attachmentIds) } : {}),
            metadata: await seal({ assessment: evaluation, visitItems: provenanceItems }) } });
}
