import { z } from 'zod';
import { isWhoEmbeddedTitle, embedded } from './icd11-embedded-contract';
import { local, whoExactRecord, exactWho, whoTiming, validLocalTitle } from './icd11-who-local-contract';

const MMS_PREFIX = 'http://id.who.int/icd/release/11/2026-01/mms/';
export const WHO_CODE_CHECK_SCHEMA = 'mediflow.reference-data.icd11-code-check.v1' as const;
const checked = { schemaVersion: z.literal('mediflow.reference-data.icd11-code-check-receipt.v1'),
    operation: z.literal('mediflow.reference_data.icd11.code_check.v1'), found: z.boolean(), checkedAt: whoTiming.completedAt, latencyMs: whoTiming.latencyMs };
const bundled = embedded.extend({ ...checked, source: z.literal('embedded') });
const live = local.extend({ ...checked, source: z.literal('live') });
export type WhoCodeCheckReceipt = Readonly<z.infer<typeof bundled> | z.infer<typeof live>>;
export type WhoCheckedCode = Readonly<{ canonicalUri: string; stemUri: string; stemCode: string; stemTitle: string }>;
export type WhoCodeCheckResult = Readonly<{
    schemaVersion: typeof WHO_CODE_CHECK_SCHEMA; code: string;
    status: 'found' | 'not_found'; entry: WhoCheckedCode | null; receipt: WhoCodeCheckReceipt;
}>;

export function isWhoCheckCode(value: unknown): value is string {
    return typeof value === 'string' && value.length <= 32 && value !== 'N/A'
        && /^[A-Z0-9][A-Z0-9.-]*(?:[&/][A-Z0-9][A-Z0-9.-]*)*$/u.test(value);
}
export function isWhoCheckStemUri(value: unknown): value is string {
    return typeof value === 'string' && value.startsWith(MMS_PREFIX)
        && /^[1-9][0-9]{0,19}(?:\/(?:other|unspecified))?$/u.test(value.slice(MMS_PREFIX.length));
}
export function whoCodeInfoReference(code: string): string {
    if (!isWhoCheckCode(code)) throw new Error('Invalid WHO code');
    return `${MMS_PREFIX}codeinfo/${encodeURIComponent(code)}`;
}
export function parseWhoCodeInfo(value: unknown, requestedCode: string): Omit<WhoCheckedCode, 'stemTitle'> | null {
    if (!isWhoCheckCode(requestedCode) || !value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    const stemCode = requestedCode.split(/[&/]/u)[0];
    if (raw.code !== requestedCode || raw['@id'] !== whoCodeInfoReference(requestedCode)
        || !isWhoCheckStemUri(raw.stemId)
        || (/[&/]/u.test(requestedCode) ? raw.stemCode !== stemCode : raw.stemCode !== undefined && raw.stemCode !== stemCode)) return null;
    return Object.freeze({ canonicalUri: raw['@id'] as string, stemUri: raw.stemId, stemCode });
}
export function parseWhoStemTitle(value: unknown, expected: Omit<WhoCheckedCode, 'stemTitle'>): string | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const raw = value as Record<string, unknown>;
    if (raw['@id'] !== expected.stemUri || raw.code !== expected.stemCode) return null;
    const title = whoExactRecord(raw.title, ['@language', '@value']);
    if (!title || title['@language'] !== 'en' || typeof title['@value'] !== 'string') return null;
    const text = title['@value'];
    return validLocalTitle(text) ? text : null;
}
export function parseWhoCodeCheckReceipt(value: unknown): WhoCodeCheckReceipt | null {
    return exactWho(bundled, value) ?? exactWho(live, value);
}
export function parseWhoCodeCheckResult(value: unknown, requestedCode: string): WhoCodeCheckResult | null {
    const root = whoExactRecord(value, ['schemaVersion', 'code', 'status', 'entry', 'receipt']);
    if (!root || root.schemaVersion !== WHO_CODE_CHECK_SCHEMA || !isWhoCheckCode(requestedCode)
        || root.code !== requestedCode || !['found', 'not_found'].includes(root.status as string)) return null;
    const receipt = parseWhoCodeCheckReceipt(root.receipt);
    if (!receipt || (receipt.source === 'embedded' && /[&/]/u.test(requestedCode)) || receipt.found !== (root.status === 'found')) return null;
    if (root.status === 'not_found') return root.entry === null ? Object.freeze({ ...root, receipt }) as WhoCodeCheckResult : null;
    const entry = whoExactRecord(root.entry, ['canonicalUri', 'stemUri', 'stemCode', 'stemTitle']);
    if (!entry || entry.canonicalUri !== whoCodeInfoReference(requestedCode) || !isWhoCheckStemUri(entry.stemUri)
        || entry.stemCode !== requestedCode.split(/[&/]/u)[0]) return null;
    const title = receipt.source === 'embedded'
        ? isWhoEmbeddedTitle(entry.stemTitle) ? entry.stemTitle : null
        : parseWhoStemTitle({ '@id': entry.stemUri, code: entry.stemCode,
            title: { '@language': 'en', '@value': entry.stemTitle } }, entry as Omit<WhoCheckedCode, 'stemTitle'>);
    return title ? Object.freeze({ ...root, entry: Object.freeze(entry), receipt }) as WhoCodeCheckResult : null;
}
