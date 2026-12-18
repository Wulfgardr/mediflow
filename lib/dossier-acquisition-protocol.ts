import { z } from 'zod';

const reference = z.string().min(1).max(128);
const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const version = z.int().positive();
const sealed = z.string().min(1).max(128 * 1024).regex(/^ENC:[A-Za-z0-9+/]{16}:[A-Za-z0-9+/]+={0,2}$/u);
const target = { patientId: reference, attachmentId: reference };
const observed = z.strictObject({ id: reference, version });
const currentness = z.strictObject({ sourceRef: digest, revision: version, freshnessEpoch: version });
export const reconciliationSource = z.strictObject({ ambulatoryId: reference, patientVersion: version,
    attachmentId: reference, currentness, entry: observed.optional(), therapies: z.never().optional() });
export const reconciliationTherapy = reconciliationSource.extend({ entry: observed, therapies: z.array(observed).max(10_000) });
export const dossierAcquisitionRequestSchema = z.discriminatedUnion('action', [
    z.strictObject({ action: z.literal('load'), ...target }),
    z.strictObject({ action: z.literal('prepare'), ...target, fileName: z.string().min(1).max(512),
        sourceSha256: digest, bytes: z.string().max(14 * 1024 * 1024), expected: currentness }),
    z.strictObject({ action: z.literal('commit'), ...target, ticket: z.uuid(),
        observed: z.array(observed).max(10_000), observedPrescriptions: z.array(observed).max(10_000).optional(), rows: z.array(z.discriminatedUnion('action', [
            z.strictObject({ action: z.literal('create'), itemId: reference, title: sealed, content: sealed, metadata: sealed, attachments: sealed }),
            z.strictObject({ action: z.literal('already_present'), itemId: reference, record: observed }),
            z.strictObject({ action: z.literal('review'), itemId: reference, reason: z.enum(['conflicting_record', 'comparison_unreadable']) }),
        ])).max(128) }),
    z.strictObject({ action: z.literal('withdraw'), ...target, itemId: reference.optional() }),
]);
export type DossierAcquisitionRequest = z.infer<typeof dossierAcquisitionRequestSchema>;
export type DossierAcquisitionCommit = Extract<DossierAcquisitionRequest, { action: 'commit' }>;
