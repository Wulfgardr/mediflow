import { z } from 'zod';
import { resolveStaticTerminology } from '../terminology';
import { operation, recipient, proposalType, reporterRole, excludedSegment, relativeDay, fact, MAX_FACTS, MAX_REPORTERS } from '../../packages/aip/src/desktop-chat-channel';
export * from '../../packages/aip/src/desktop-chat-channel';

export const CONFIRMATION_MS = 30_000;
export const WEB_IDLE_MS = 300_000;
const localId = z.string().min(1).max(256);
const selection = z.strictObject({
    archiveGeneration: localId, selectionEpoch: z.int().nonnegative(), patientId: localId, visitId: localId.nullable(),
});
export const request = z.strictObject({
    recipient, operation, returnType: proposalType, sourceId: localId, requestId: localId,
});
export type ReleaseRequest = z.infer<typeof request>;
export type DesktopSelection = z.infer<typeof selection>;
export const selectionSchema = selection;

const maximumMeasure = { '8480-6': 400, '8462-4': 300, '8867-4': 400, '59408-5': 100, '8310-5': 50, '29463-7': 700 };
const sectionKind = { diagnoses: 'diagnosis', therapies: 'therapy', measurements: 'measurement', checkups: 'checkup' } as const;

export type CatalogContains = (system: 'ATC' | 'ICD-11', code: string) => boolean;
export function admitsFact(value: z.infer<typeof fact>, section: ReleaseRequest['operation'], contains: CatalogContains) {
    if (section !== 'document' && section !== 'history' && section !== 'reviewed_visit' && section !== 'recorded_visit'
        && value.kind !== sectionKind[section]) return false;
    switch (value.kind) {
        case 'therapy': return (value.dose === null) === (value.unit === null) && contains('ATC', value.atc) === true;
        case 'diagnosis': return contains('ICD-11', value.icd11) === true;
        case 'measurement': return value.value <= maximumMeasure[value.loinc]
            && resolveStaticTerminology('LOINC', value.loinc)?.defaultUnit === value.unit;
        case 'checkup': return true;
    }
}

export const localSource = z.strictObject({
    selection, sourceId: localId, revision: localId, operation,
    segments: z.array(z.union([
        z.strictObject({ kind: z.literal('patient_fact'), factId: localId, subjectId: localId,
            dayOffset: relativeDay, value: fact,
            reporters: z.array(z.strictObject({ role: reporterRole, personId: localId })).max(MAX_REPORTERS) }),
        z.strictObject({ kind: excludedSegment, text: z.string().max(64_000).optional() }),
    ])).max(MAX_FACTS),
});

export function sameSelection(a: DesktopSelection, b: DesktopSelection | null) {
    return b !== null && a.archiveGeneration === b.archiveGeneration && a.selectionEpoch === b.selectionEpoch
        && a.patientId === b.patientId && a.visitId === b.visitId;
}
