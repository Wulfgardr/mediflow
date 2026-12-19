import { z } from 'zod';
import { whoBase, whoDigest, whoTiming, exactWho, isWhoCanonicalMmsUri, whoExactRecord } from './icd11-who-local-contract';

export const WHO_EMBEDDED_BINDING = 'who.icd11.2026-01.mms.en.embedded.v1' as const;
export const WHO_EMBEDDED_LABEL = 'Catalogo WHO incorporato, release 2026-01';
export const WHO_EMBEDDED_ATTRIBUTION = 'ICD-11, World Health Organization (WHO), CC BY-ND 3.0 IGO';
const embedded = whoBase.extend({ bindingId: z.literal(WHO_EMBEDDED_BINDING), datasetSnapshotId: whoDigest });
const receiptSchema = embedded.extend({ ...whoTiming, source: z.literal('embedded'), resultCount: z.int(),
    schemaVersion: z.literal('mediflow.reference-data.icd11-search-receipt.v3'), operation: z.literal('mediflow.reference_data.icd11.search.v3') });
const readiness = whoBase.extend({ deployment: z.literal('embedded'), schemaVersion: z.literal('mediflow.reference-data.icd11-who-readiness.v3'),
    status: z.enum(['available', 'unavailable', 'disabled']), catalogState: z.enum(['ready', 'absent', 'unverified']), datasetSnapshotId: whoDigest.nullable() });
export type WhoEmbeddedReference = Readonly<z.infer<typeof embedded>>;
export type WhoEmbeddedReceipt = Readonly<z.infer<typeof receiptSchema>>;
export type WhoEmbeddedReadiness = Readonly<z.infer<typeof readiness>>;
export type WhoEmbeddedEntry = Readonly<{ code: string; description: string; system: 'ICD-11'; canonicalUri: string }>;
export type WhoEmbeddedSearchResult = Readonly<{ entries: readonly WhoEmbeddedEntry[]; partial: boolean; receipt: WhoEmbeddedReceipt }>;
export function isWhoEmbeddedTitle(value: unknown): value is string {
    return typeof value === 'string' && Boolean(value.trim()) && value.length <= 4096
        && !/[\u0000-\u001f\u007f\u061c\u200e\u200f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(value)
        && !/[<>]/u.test(value.replace(/[<>](?=\s*\d)/gu, ''));
}
export const parseWhoEmbeddedReference = (value: unknown): WhoEmbeddedReference | null => exactWho(embedded, value);
export function parseWhoEmbeddedReadiness(value: unknown): WhoEmbeddedReadiness | null {
    const r = exactWho(readiness, value);
    return r?.status === 'available' && (r.catalogState !== 'ready' || !r.datasetSnapshotId) ? null : r;
}
export function parseWhoEmbeddedSearchResponse(value: unknown): WhoEmbeddedSearchResult | null {
    const root = whoExactRecord(value, ['schemaVersion', 'entries', 'partial', 'receipt']);
    if (!root || root.schemaVersion !== 'mediflow.reference-data.icd11-search-response.v3'
        || !Array.isArray(root.entries) || root.entries.length > 25 || typeof root.partial !== 'boolean') return null;
    const entries: WhoEmbeddedEntry[] = [], seen = new Set<string>();
    for (const raw of root.entries) {
        const e = whoExactRecord(raw, ['code', 'description', 'system', 'canonicalUri']);
        if (!e || typeof e.code !== 'string' || !/^[A-Z0-9][A-Z0-9.-]{0,31}$/u.test(e.code)
            || seen.has(e.code) || e.system !== 'ICD-11' || !isWhoCanonicalMmsUri(e.canonicalUri, e.code)
            || !isWhoEmbeddedTitle(e.description)) return null;
        seen.add(e.code); entries.push(Object.freeze(e) as WhoEmbeddedEntry);
    }
    const receipt = exactWho(receiptSchema, root.receipt);
    return receipt?.resultCount === entries.length ? { entries, partial: root.partial, receipt } : null;
}
