import { z } from 'zod';
import { catalogSelectionSchema } from './api-schemas/prescriptions';

const sealed = z.string().max(2_000_000).regex(/^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]{22,}={0,2}$/u)
    .refine(value => (value.length - 21) % 4 === 0);
const id = z.string().uuid();
const code = z.string().min(1).max(64).refine(value => value === value.trim());
const label = z.string().min(1).max(2048).refine(value => value === value.trim());
const date = z.string().datetime({ offset: true });
const diagnosis = z.object({
    id, kind: z.literal('diagnosis'), code, description: label, canonicalUri: z.string().max(512),
    datasetSnapshotId: z.string().regex(/^sha256:[a-f0-9]{64}$/u),
}).strict();
const exemption = z.object({
    id, kind: z.literal('exemption'), code, description: label, catalogUpdatedAt: date.nullable(), startDate: z.string().date(),
}).strict();
const therapy = z.object({
    id, kind: z.literal('therapy'), reported: z.boolean().optional(), aic: code, drugName: label, catalogVersion: label, catalogSha256: z.string().regex(/^[a-f0-9]{64}$/u), dosage: label, motivation: sealed.optional(),
}).strict();
const prosthetic = z.object({
    id, kind: z.literal('prosthetic'), selection: catalogSelectionSchema, catalogDescription: label,
    description: sealed, clinicalReason: sealed, measures: sealed.optional(),
}).strict();
const scale = z.object({
    id, kind: z.literal('scale'), scaleId: code, answers: z.record(z.string().max(100), z.union([z.number(), z.string().max(4096)])),
    title: sealed, content: sealed, metadata: sealed,
}).strict();
const checkup = z.object({
    id, kind: z.literal('checkup'), date, title: label, notes: sealed.optional(),
}).strict();

export const selection = diagnosis.omit({ id: true, kind: true }).extend({ code: z.string().regex(/^[A-Z0-9][A-Z0-9.-]{0,31}$/u) });
const decision = z.strictObject({ confirmed: z.literal(true), diagnosisId: z.string().regex(/^[A-Za-z0-9_-]{1,64}$/u), previous: z.string().max(160).nullable(), selection: selection.nullable() });
export function decisionPrefix(diagnosisId: string) { return 'dx1.' + diagnosisId + '.'; }
export function decisionId(d: z.infer<typeof decision>, count: number, attempt: string) {
    const action = !d.selection ? 'revoca' : d.previous && !d.previous.includes('.revoca.') ? 'sostituzione' : 'adozione';
    return decisionPrefix(d.diagnosisId) + String(count + 1).padStart(8, '0') + '.' + action + '.' + attempt;
}

export const visitCommitSchema = z.object({
    decision: decision.optional(), entryAttempt: id, patientId: z.string().min(1).max(256), ambulatoryId: z.string().min(1).max(256),
    expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 1),
    entry: z.object({ type: z.enum(['visit', 'phone', 'exam', 'hospitalization', 'access', 'note', 'remote']),
        date, setting: z.enum(['home', 'hospital', 'ambulatory']).optional(), title: sealed, content: sealed, metadata: sealed,
        attachments: sealed.optional() }).strict(),
    attachmentIds: z.array(id).min(1).max(50).optional(),
    items: z.array(z.discriminatedUnion('kind', [diagnosis, therapy, prosthetic, exemption, scale, checkup])).max(100),
    profile: z.object({ diagnoses: sealed.optional(), exemptions: sealed.optional(), exemptionDetails: sealed.optional() }).strict(),
}).strict().refine(value => {
    if (value.decision) return value.entry.type === 'note' && !value.items.length && !value.attachmentIds && !value.entry.attachments
        && !value.profile.exemptions && !value.profile.exemptionDetails && (!value.decision.previous || !value.profile.diagnoses);
    if (Boolean(value.attachmentIds) !== Boolean(value.entry.attachments)
        || new Set(value.attachmentIds).size !== (value.attachmentIds?.length ?? 0)) return false;
    if (new Set([value.entryAttempt, ...value.items.map(item => item.id)]).size !== value.items.length + 1) return false;
    const diagnoses = value.items.some(item => item.kind === 'diagnosis');
    const exemptions = value.items.some(item => item.kind === 'exemption');
    return diagnoses === Boolean(value.profile.diagnoses) && exemptions === Boolean(value.profile.exemptions)
        && exemptions === Boolean(value.profile.exemptionDetails);
});

export type VisitCommit = z.infer<typeof visitCommitSchema>;
export type VisitItem = VisitCommit['items'][number];
export type VisitReceipt = {
    entryId: string; patientVersion: number; auditEventId: string;
    items: Array<{ kind: VisitItem['kind']; id: string; sourceEntryId: string }>;
};
