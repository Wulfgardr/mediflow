import { z } from 'zod';
import { resolveStaticTerminology } from '../terminology';

export const CONFIRMATION_MS = 30_000;
export const WEB_IDLE_MS = 300_000;
export const MAX_FACTS = 100;
export const MAX_REPORTERS = 4;
export const MAX_REFINEMENTS = 32;

export const recipient = z.discriminatedUnion('host', [
    z.strictObject({ host: z.literal('claude_desktop'), provider: z.literal('anthropic') }),
    z.strictObject({ host: z.literal('chatgpt_codex_local'), provider: z.literal('openai') }),
]);
export type DesktopRecipient = z.infer<typeof recipient>;

export const operation = z.enum(['history', 'diagnoses', 'therapies', 'measurements', 'checkups', 'document', 'reviewed_visit']);
export const proposalType = z.enum(['visit_note', 'therapy', 'checkup', 'diagnosis']);
export const reporterRole = z.enum(['caregiver', 'clinician']);
export const excludedSegment = z.enum(['tangent', 'third_party', 'interruption', 'phone_call', 'unrepresented']);
export const alias = z.string().regex(/^[a-f0-9]{32}$/u);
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

const drug = z.string().regex(/^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$/u);
const diagnosis = z.string().regex(/^[A-Z0-9]{4}(?:\.[A-Z0-9]{1,3})?$/u);
const quantity = z.number().min(0).max(10_000).refine(n => Number(n.toFixed(3)) === n);

const fact = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('diagnosis'), icd11: diagnosis, status: z.enum(['present', 'absent', 'uncertain']) }),
    z.strictObject({ kind: z.literal('therapy'), atc: drug, status: z.enum(['active', 'stopped', 'uncertain']),
        dose: quantity.positive().nullable(), unit: z.enum(['mg', 'g', 'ug', 'mL', '[iU]']).nullable() }),
    z.strictObject({ kind: z.literal('measurement'), loinc: z.enum(['8480-6', '8462-4', '8867-4', '59408-5', '8310-5', '29463-7']),
        value: quantity, unit: z.enum(['mm[Hg]', '/min', '%', 'Cel', 'kg']) }),
    z.strictObject({ kind: z.literal('checkup'), status: z.enum(['planned', 'completed', 'cancelled', 'uncertain']) }),
]);

const maximumMeasure = { '8480-6': 400, '8462-4': 300, '8867-4': 400, '59408-5': 100, '8310-5': 50, '29463-7': 700 };
const sectionKind = { diagnoses: 'diagnosis', therapies: 'therapy', measurements: 'measurement', checkups: 'checkup' } as const;

export type CatalogContains = (system: 'ATC' | 'ICD-11', code: string) => boolean;
export function admitsFact(value: z.infer<typeof fact>, section: ReleaseRequest['operation'], contains: CatalogContains) {
    if (section !== 'document' && section !== 'history' && section !== 'reviewed_visit' && value.kind !== sectionKind[section]) return false;
    switch (value.kind) {
        case 'therapy': return (value.dose === null) === (value.unit === null) && contains('ATC', value.atc) === true;
        case 'diagnosis': return contains('ICD-11', value.icd11) === true;
        case 'measurement': return value.value <= maximumMeasure[value.loinc]
            && resolveStaticTerminology('LOINC', value.loinc)?.defaultUnit === value.unit;
        case 'checkup': return true;
    }
}

const relativeDay = z.int().min(-3650).max(365);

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

const releasedFact = z.strictObject({
    fact: alias, reporters: z.array(z.strictObject({ role: reporterRole, alias })).max(MAX_REPORTERS),
    dayOffset: relativeDay, value: fact,
});

export const clinicalProjection = z.strictObject({
    version: z.literal(1), operation, returnType: proposalType, patient: alias, source: alias, revision: alias,
    coverage: z.enum(['complete', 'partial']), facts: z.array(releasedFact).max(MAX_FACTS),
});

export type ReleasedFact = z.infer<typeof releasedFact>;
export type ClinicalProjection = z.infer<typeof clinicalProjection>;
