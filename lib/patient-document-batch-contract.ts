import { z } from 'zod';

export const DOSSIER_BATCH_LIMIT = 500;
export const DOSSIER_BATCH_DIGEST = /^[0-9a-f]{64}$/u;

const field = z.string().max(256);
const identity = z.strictObject({ firstName: field, lastName: field, taxCode: field, birthDate: field });
const row = z.strictObject({ sourceName: z.string().min(1).max(1024), sourceDigest: z.string().regex(DOSSIER_BATCH_DIGEST), identity });
export type DossierBatchIdentity = Readonly<z.output<typeof identity>>;
export type DossierBatchRow = Readonly<z.output<typeof row>>;
export function isDossierBatchRow(value: unknown): value is DossierBatchRow {
    return row.safeParse(value).success;
}

async function digest(value: unknown): Promise<string> {
    const bytes = new TextEncoder().encode(JSON.stringify(value));
    try {
        const result = await crypto.subtle.digest('SHA-256', bytes);
        return Array.from(new Uint8Array(result), byte => byte.toString(16).padStart(2, '0')).join('');
    } finally { bytes.fill(0); }
}

export function dossierBatchRowDigest({ sourceName, sourceDigest, identity }: DossierBatchRow): Promise<string> {
    return digest(['dossier-patient-v1', sourceName, sourceDigest, identity.firstName, identity.lastName, identity.taxCode, identity.birthDate]);
}

export function dossierBatchDigest(rows: readonly string[]): Promise<string> {
    return digest(['dossier-batch-v1', rows]);
}
