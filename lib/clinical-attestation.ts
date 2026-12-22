import { z } from 'zod';

export const attestationSchema = z.strictObject({
    status: z.enum(['documented', 'reported', 'to_verify']),
    by: z.enum(['patient', 'caregiver', 'clinician']).optional(),
    evidence: z.strictObject({ attachmentId: z.string().min(1).max(256), quote: z.string().trim().min(1).max(600) }).optional(),
}).refine(value => value.status !== 'documented' || Boolean(value.evidence));
export type Attestation = z.infer<typeof attestationSchema>;
export const statusLabels = { documented: 'Con riscontro', reported: 'Riferito', to_verify: 'Da accertare' };
export const informants = { patient: 'paziente', caregiver: 'familiare o assistente', clinician: 'medico' };

export function attestationLabel(value?: Attestation) {
    if (!value) return '';
    return [statusLabels[value.status], value.by && informants[value.by]].filter(Boolean).join(' · ');
}

export function therapyLabel(row: { status?: string; reportSource?: string | null; reportedOn?: string | null }) {
    if (row.status === 'unverified') return statusLabels.to_verify;
    if (!row.reportedOn || !row.reportSource) return '';
    if (row.reportSource === 'document') return statusLabels.documented;
    const by = row.reportSource;
    return by === 'patient' || by === 'caregiver' || by === 'clinician' ? attestationLabel({ status: 'reported', by }) : '';
}
