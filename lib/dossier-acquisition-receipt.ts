import { z } from 'zod';
import { readDossierStepBounds } from './domain/documents/dossier-step-map';

export const cdaAcquisitionDateRoleSchema = z.enum(['document_creation', 'document_date', 'visit', 'exam', 'discharge']);

export const dossierAcquisitionReasons = [
    'admitted_document', 'origin_uncertain', 'excluded_origin', 'multiple_subjects', 'identity_unverified',
    'identity_duplicate', 'identity_mismatch', 'profile_unqualified', 'not_definitive', 'document_revision', 'superseded_version', 'map_unavailable', 'passage_missing', 'table_text_unresolved',
    'date_unverified', 'no_readable_rows', 'source_values_conflict', 'missing_subject', 'missing_nre', 'missing_date', 'missing_kind', 'missing_description', 'missing_quantity',
    'missing_code', 'model_only', 'conflicting_record', 'comparison_unreadable', 'comparison_changed', 'source_changed',
    'session_changed', 'same_record', 'record_created', 'record_withdrawn', 'record_modified', 'record_has_derivatives', 'write_failed',
] as const;

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const position = z.strictObject({
    page: z.int().positive(),
    stepId: z.string().max(512),
    bounds: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).refine(readDossierStepBounds),
    field: z.enum(['title', 'text', 'date', 'subject', 'nre', 'kind', 'description', 'quantity', 'code', 'prescriber', 'total']),
});
const profile = z.enum(['cda2-document-v1', 'prescription-reminder-v1']);
export const acquisitionSourceSchema = z.strictObject({
    profile,
    readerProfile: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}:v[1-9][0-9]{0,3}$/u).optional(),
    readerProfileSha256: digest.optional(),
    sourceSha256: digest,
    dateRole: cdaAcquisitionDateRoleSchema.optional(),
    passages: z.array(position).max(64),
    xml: z.strictObject({ attachmentSha256: digest, path: z.string().max(2048), datePath: z.string().min(1).max(2048).optional() }).optional(),
});
export const dossierAcquisitionItemSchema = z.strictObject({
    itemId: z.string().min(1).max(128),
    status: z.enum(['acquired', 'review', 'already_present', 'excluded', 'withdrawn', 'withdrawal_blocked']),
    reason: z.enum(dossierAcquisitionReasons),
    source: acquisitionSourceSchema.optional(),
    recordId: z.string().min(1).max(128).optional(),
    version: z.int().positive().optional(),
});
export const dossierAcquisitionReceiptSchema = z.strictObject({
    patientId: z.string().min(1).max(128),
    attachmentId: z.string().min(1).max(128),
    sourceSha256: digest,
    revision: z.int().nonnegative(),
    items: z.array(dossierAcquisitionItemSchema).max(128),
});

export type DossierAcquisitionSource = z.infer<typeof acquisitionSourceSchema>;
export type DossierAcquisitionItem = z.infer<typeof dossierAcquisitionItemSchema>;
export type DossierAcquisitionReceipt = z.infer<typeof dossierAcquisitionReceiptSchema>;
export type DossierAcquisitionReason = DossierAcquisitionItem['reason'];
