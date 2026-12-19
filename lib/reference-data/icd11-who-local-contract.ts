import { z } from 'zod';
// Public data-only contract. No runtime, environment, HTTP or credential imports.
export const WHO_LOCAL_BINDING_ID = 'who.icd11.v2.2026-01.mms.en.local.v1' as const;
export const WHO_LOCAL_TTL_MS = 86_400_000;
export const WHO_LOCAL_ATTRIBUTION = 'ICD-11, World Health Organization (WHO), CC BY-ND 3.0 IGO';
export type WhoLocalStatus = 'disabled' | 'configuration_required' | 'configured' | 'available' | 'unavailable';
export type WhoLocalEntry = Readonly<{ code: string; description: string; system: 'ICD-11'; canonicalUri: string }>;
export const whoBase = z.object({ releaseId: z.literal('2026-01'), language: z.literal('en') });
export const whoDigest = z.string().refine(isWhoArtifactDigest);
export const local = whoBase.extend({ bindingId: z.literal(WHO_LOCAL_BINDING_ID), imageDigest: whoDigest, datasetSnapshotId: whoDigest });
export const whoTiming = { completedAt: z.string().refine(timestamp), latencyMs: z.int().nonnegative() };
const localReceipt = local.extend({ ...whoTiming, deployment: z.literal('local'), source: z.enum(['live', 'cache']),
    schemaVersion: z.literal('mediflow.reference-data.icd11-search-receipt.v2'), operation: z.literal('mediflow.reference_data.icd11.search.v2'),
    resultCount: z.number(), fetchedAt: whoTiming.completedAt, expiresAt: whoTiming.completedAt });
const readiness = local.extend({ deployment: z.literal('local'), schemaVersion: z.literal('mediflow.reference-data.icd11-who-readiness.v2'),
    status: z.enum(['disabled', 'configuration_required', 'configured', 'available', 'unavailable']),
    imageDigest: whoDigest.nullable(), datasetSnapshotId: whoDigest.nullable(), lastLiveObservedAt: whoTiming.completedAt.nullable(),
    lastResultSource: localReceipt.shape.source.nullable() });
export type WhoLocalReference = Readonly<z.infer<typeof local>>;
export type WhoLocalReceipt = Readonly<z.infer<typeof localReceipt>>;
export type WhoLocalSearchResult = Readonly<{ entries: readonly WhoLocalEntry[]; partial: boolean; receipt: WhoLocalReceipt }>;
export type WhoLocalReadiness = Readonly<z.infer<typeof readiness>>;

export function exactWho<T extends z.ZodObject>(schema: T, value: unknown) {
    const parsed = schema.safeParse(whoExactRecord(value, Object.keys(schema.shape)));
    return parsed.success ? Object.freeze(parsed.data) : null;
}

export function isWhoArtifactDigest(value: unknown): value is string {
    return typeof value === 'string' && /^sha256:[a-f0-9]{64}$/u.test(value);
}

function isWhoEntityUri(value: unknown): value is string {
    return typeof value === 'string'
        && /^http:\/\/id\.who\.int\/icd\/release\/11\/2026-01\/mms\/[1-9][0-9]{0,19}(?:\/(?:other|unspecified))?$/u.test(value);
}

/* WHO identifies a code combination through its official CodeInfo resource. */
const CODEINFO_PREFIX = 'http:' + '//id.who.int/icd/release/11/2026-01/mms/codeinfo/';
const isCombinationCode = (code: string) => code.length <= 32
    && /^[A-Z0-9][A-Z0-9.-]*(?:[&/][A-Z0-9][A-Z0-9.-]*)+$/u.test(code) && code !== 'N/A';

export function isWhoCanonicalMmsUri(value: unknown, code?: string): value is string {
    if (isWhoEntityUri(value)) return code === undefined || !/[&/]/u.test(code);
    if (typeof value !== 'string' || !value.startsWith(CODEINFO_PREFIX)) return false;
    try {
        const decoded = decodeURIComponent(value.slice(CODEINFO_PREFIX.length));
        return isCombinationCode(decoded) && (code === undefined || decoded === code)
            && value === CODEINFO_PREFIX + encodeURIComponent(decoded);
    } catch { return false; }
}

export function resolveWhoSearchReference(value: unknown, code: string): string | null {
    if (isWhoEntityUri(value)) return /[&/]/u.test(code) ? null : value;
    if (typeof value !== 'string' || value.length > 4096 || !isCombinationCode(code)) return null;
    const references = value.split(/ ([&/]) /u);
    const codes = code.split(/([&/])/u);
    if (references.length !== codes.length || references.length < 3) return null;
    for (let index = 0; index < references.length; index += 1) {
        if (index % 2 === 0 ? !isWhoEntityUri(references[index]) : references[index] !== codes[index]) return null;
    }
    return CODEINFO_PREFIX + encodeURIComponent(code);
}

export function whoExactRecord(value: unknown, keys: readonly string[]): Record<string, unknown> | null {
    try {
        if (!value || typeof value !== 'object' || Array.isArray(value)
            || Object.getPrototypeOf(value) !== Object.prototype) return null;
        const ownKeys = Reflect.ownKeys(value);
        const descriptors = Object.getOwnPropertyDescriptors(value);
        if (ownKeys.length !== keys.length || ownKeys.some(key => typeof key !== 'string' || !keys.includes(key))) return null;
        const copy: Record<string, unknown> = {};
        for (const key of keys) {
            const descriptor = descriptors[key];
            if (!descriptor?.enumerable || !('value' in descriptor)) return null;
            copy[key] = descriptor.value;
        }
        return copy;
    } catch { return null; }
}

function timestamp(value: unknown): value is string {
    if (typeof value !== 'string') return false;
    try { return new Date(value).toISOString() === value; } catch { return false; }
}

export const parseWhoLocalReference = (value: unknown): WhoLocalReference | null => exactWho(local, value);
export function parseWhoLocalReceipt(value: unknown, count: number): WhoLocalReceipt | null {
    const r = exactWho(localReceipt, value);
    if (!r || r.resultCount !== count) return null;
    const fetched = Date.parse(r.fetchedAt), expires = Date.parse(r.expiresAt), completed = Date.parse(r.completedAt);
    if (expires - fetched !== WHO_LOCAL_TTL_MS || completed < fetched || completed >= expires
        || (r.source === 'live' && completed - fetched > r.latencyMs)) return null;
    return r;
}

export function parseWhoLocalSearchResponse(value: unknown): WhoLocalSearchResult | null {
    return whoSearchResponse(value, 'v2', /^[A-Z0-9][A-Z0-9.&/-]{0,31}$/u, validLocalTitle, parseWhoLocalReceipt);
}
export function validLocalTitle(text: unknown) {
    return !(typeof text !== 'string' || !text || text.length > 4096
            || text !== text.trim().replace(/\s+/gu, ' ')
            || /[\u0000-\u001f\u007f<>\u061c\u200e\u200f\ud800-\udfff\u202a-\u202e\u2066-\u2069]/u.test(text));
}
export function whoSearchResponse<T>(value: unknown, version: 'v2' | 'v3', pattern: RegExp, validTitle: (text: unknown) => boolean,
    parse: (raw: unknown, count: number) => T | null) {
    const root = whoExactRecord(value, ['schemaVersion', 'entries', 'partial', 'receipt']);
    if (!root || root.schemaVersion !== 'mediflow.reference-data.icd11-search-response.' + version
        || typeof root.partial !== 'boolean' || !Array.isArray(root.entries) || root.entries.length > 25) return null;
    const seen = new Set<string>();
    const entries: WhoLocalEntry[] = [];
    for (const raw of root.entries) {
        const e = whoExactRecord(raw, ['code', 'description', 'system', 'canonicalUri']);
        if (!e || typeof e.code !== 'string' || !pattern.test(e.code)
            || e.code === 'N/A' || seen.has(e.code) || e.system !== 'ICD-11'
            || !validTitle(e.description)
            || !isWhoCanonicalMmsUri(e.canonicalUri, e.code)) return null;
        seen.add(e.code); entries.push(Object.freeze(e) as WhoLocalEntry);
    }
    const receipt = parse(root.receipt, entries.length);
    return receipt ? Object.freeze({ entries: Object.freeze(entries), partial: root.partial, receipt }) : null;
}

export function parseWhoLocalReadiness(value: unknown): WhoLocalReadiness | null {
    const r = exactWho(readiness, value);
    if (!r) return null;
    if (!['disabled', 'configuration_required'].includes(r.status as string)
        && (!r.imageDigest || !r.datasetSnapshotId)) return null;
    if (r.status === 'available' && r.lastLiveObservedAt === null) return null;
    return r;
}
