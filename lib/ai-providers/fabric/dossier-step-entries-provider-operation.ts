import 'server-only';
import { renderEmissionPlan, emissionPlan, emissionUnit } from '../../ai-preparation/emission-plan';
import { withDateOffsetNote } from '../../ai-preparation/date-offset-note';
import {
    createContentPreparation, readPreparedContent, closePreparedContent,
    type PlaceholderFieldPolicy, type PreparationRecognizer, type PreparedContentRead,
} from '../../ai-preparation/preparation-core';
import { hasPlaceholderSyntax, type RedactionSessionInput } from '../../ai-redaction-session';
import {
    buildDossierStepEntriesRequest, DOSSIER_STEP_ENTRIES_JSON_SCHEMA, DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA,
    parseDossierStepEntriesResponse, type DossierStepEntriesParseError, type DossierStepEntriesRequest,
} from '../../domain/documents/dossier-step-entries-contract';
import { dossierStepEntriesPrompt, dossierStepEntriesPromptParts } from '../../domain/documents/dossier-step-entries-prompt';
import { verifyDossierStepEntries, type DossierStepEntriesVerification } from '../../domain/documents/dossier-step-entries-verifier';
import type { DossierStepMap } from '../../domain/documents/dossier-step-map';
import type { ProviderEgressBoundary, ProviderEgressDenial } from '../../ai-provider-egress/provider-egress-boundary';
import type { ProviderEgressDataClass } from '../../ai-provider-egress/provider-egress-consent';
import type { ProviderEgressProvider } from '../../ai-provider-egress/provider-egress-settings';
import { isSyntheticStepRequest } from '../../ai-provider-egress/synthetic-step-documents';
import type { ProviderOperationReceiptV2 } from '../v2/provider-operation-policy';

export const PROVIDER_STEP_ENTRIES_RECEIPT_SCHEMA = 'mediflow.ai.provider-step-entries-receipt.v1' as const;
const UNSUPPORTED_SCHEMA_KEYWORDS = new Set(['minItems', 'maxItems', 'minLength', 'maxLength', 'minimum', 'maximum']);
const DATE_FIELD: PlaceholderFieldPolicy = Object.freeze({ roles: new Set(['GG', 'DAT'] as const), singleValue: true });
const ENTRY_TEXT_FIELDS = new Set(['concept', 'dose']);
const ENTRY_DATE_FIELDS = new Set(['eventDate']);

export type PreparedProviderEgress = Readonly<{
    handle: object; functionId: 'dossier_step_entries'; dataClass: ProviderEgressDataClass; outputSchema: Readonly<Record<string, unknown>>;
}>;
const registered = new WeakMap<object, PreparedProviderEgress>();

export type ProviderStepEntriesSource = Readonly<{
    map: DossierStepMap; currentSourceSha256: string; documentType?: string | null; verifiedDocumentDate?: string | null;
}>;
export type PreparedProviderStepEntries = Readonly<{
    kind: 'prepared'; handle: object; request: DossierStepEntriesRequest; source: ProviderStepEntriesSource; dataClass: ProviderEgressDataClass;
    preview: Readonly<{ text: string; payloadSha256: string; payloadBytes: number; entityCounts: Readonly<Record<string, number>> }>;
    close(): Promise<void>;
}>;
export type ProviderStepEntriesPreparation =
    | Readonly<{ kind: 'abstained'; reason: 'map_unavailable' | 'no_steps' | 'too_large' | 'map_not_current' | 'preparation_failed' }>
    | PreparedProviderStepEntries;

export type ProviderStepEntriesReceipt = Readonly<{
    schemaVersion: typeof PROVIDER_STEP_ENTRIES_RECEIPT_SCHEMA; capability: 'dossier_step_entries';
    contractSchema: typeof DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA; venue: 'cloud'; provider: ProviderEgressProvider; model: string;
    dataClass: ProviderEgressDataClass; sourceSha256: string; fallbackCount: 0;
    outcome: 'verified' | 'response_invalid' | 'response_discarded' | 'provider_failed';
    providerReceipt: ProviderOperationReceiptV2 | null;
}>;
export type ProviderStepEntriesOutcome =
    | Readonly<{ kind: 'denied'; code: ProviderEgressDenial }>
    | Readonly<{ kind: 'provider_failed'; sent: boolean; receipt: ProviderStepEntriesReceipt }>
    | Readonly<{ kind: 'response_discarded'; receipt: ProviderStepEntriesReceipt }>
    | Readonly<{ kind: 'response_invalid'; error: DossierStepEntriesParseError; receipt: ProviderStepEntriesReceipt }>
    | Readonly<{ kind: 'verified'; verification: DossierStepEntriesVerification; receipt: ProviderStepEntriesReceipt }>;

function providerSchema(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(providerSchema);
    if (!value || typeof value !== 'object') return value;
    return Object.fromEntries(Object.entries(value).filter(([key]) => !UNSUPPORTED_SCHEMA_KEYWORDS.has(key))
        .map(([key, child]) => [key, providerSchema(child)]));
}
export const DOSSIER_STEP_ENTRIES_PROVIDER_SCHEMA = Object.freeze(providerSchema(DOSSIER_STEP_ENTRIES_JSON_SCHEMA)) as Readonly<Record<string, unknown>>;

function deepFreeze<T>(value: T): T {
    if (value && typeof value === 'object') for (const child of Object.values(value)) deepFreeze(child);
    return Object.freeze(value);
}

function sourceSnapshot(source: ProviderStepEntriesSource): ProviderStepEntriesSource | null {
    try {
        return deepFreeze(structuredClone({ map: source.map, currentSourceSha256: source.currentSourceSha256,
            documentType: source.documentType ?? null, verifiedDocumentDate: source.verifiedDocumentDate ?? null }));
    } catch { return null; }
}

export async function prepareDossierStepEntriesForProvider(input: ProviderStepEntriesSource, dependencies: Readonly<{
    configuration: PreparationRecognizer; knownIdentifiers?: RedactionSessionInput['knownIdentifiers']; signal?: AbortSignal;
}>): Promise<ProviderStepEntriesPreparation> {
    const source = sourceSnapshot(input);
    if (!source) return { kind: 'abstained', reason: 'preparation_failed' };
    if (source.map.sourceSha256 !== source.currentSourceSha256) return { kind: 'abstained', reason: 'map_not_current' };
    const built = buildDossierStepEntriesRequest(source.map, {
        documentType: source.documentType ?? null, verifiedDocumentDate: source.verifiedDocumentDate ?? null,
    });
    if (built.kind === 'abstained') return built;
    const plan = emissionPlan(dossierStepEntriesPromptParts(built.request).map((part) => typeof part === 'string' ? part : emissionUnit(part.data)));
    if (renderEmissionPlan(plan) !== dossierStepEntriesPrompt(built.request)) return { kind: 'abstained', reason: 'preparation_failed' };
    let job: ReturnType<typeof createContentPreparation>;
    try {
        job = createContentPreparation(plan, dependencies.configuration, (text) => ({ input: withDateOffsetNote(text) }),
            dependencies.signal, dependencies.knownIdentifiers);
    } catch { return { kind: 'abstained', reason: 'preparation_failed' }; }
    let handle: object;
    try { handle = await job.ready; } catch {
        await job.close().catch(() => undefined);
        return { kind: 'abstained', reason: 'preparation_failed' };
    }
    const read = readPreparedContent(handle);
    const dataClass: ProviderEgressDataClass = isSyntheticStepRequest(built.request) ? 'synthetic_nonclinical' : 'redacted_clinical';
    const prepared: PreparedProviderStepEntries = Object.freeze({
        kind: 'prepared', handle, request: built.request, source, dataClass,
        preview: Object.freeze({ text: (read.content as { input: string }).input, payloadSha256: read.payloadSha256,
            payloadBytes: read.payloadBytes, entityCounts: read.entityCounts }),
        close: () => closePreparedContent(handle),
    });
    registered.set(prepared, Object.freeze({ handle, functionId: 'dossier_step_entries', dataClass, outputSchema: DOSSIER_STEP_ENTRIES_PROVIDER_SCHEMA }));
    return prepared;
}

/** The egress terms of a preparation made by this module, read from its own registry; anything else, copies included, is null. */
export function readPreparedProviderEgress(prepared: unknown): PreparedProviderEgress | null {
    return prepared !== null && typeof prepared === 'object' ? registered.get(prepared) ?? null : null;
}

function restoreResponse(read: PreparedContentRead, parsed: unknown): unknown {
    const restore = (value: string, policy?: PlaceholderFieldPolicy) => {
        if (!hasPlaceholderSyntax(value)) { read.assertNoClearIdentifiers(value); return value; }
        return read.restoreText(value, policy);
    };
    const plain = (value: unknown) => {
        if (typeof value === 'string' && hasPlaceholderSyntax(value)) throw new Error('placeholder_not_allowed');
        if (typeof value === 'string') read.assertNoClearIdentifiers(value);
        return value;
    };
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return parsed;
    const root = parsed as Record<string, unknown>;
    const entries = Array.isArray(root.entries) ? root.entries.map((raw) => {
        if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return raw;
        return Object.fromEntries(Object.entries(raw as Record<string, unknown>).map(([key, value]) => {
            if (typeof value === 'string' && ENTRY_TEXT_FIELDS.has(key)) return [key, restore(value)];
            if (typeof value === 'string' && ENTRY_DATE_FIELDS.has(key)) return [key, restore(value, DATE_FIELD)];
            if (Array.isArray(value)) return [key, value.map(plain)];
            return [key, plain(value)];
        }));
    }) : root.entries;
    return Object.fromEntries(Object.entries(root).map(([key, value]) => {
        if (key === 'entries') return [key, entries];
        if (key === 'documentDate' && typeof value === 'string') return [key, restore(value, DATE_FIELD)];
        return [key, plain(value)];
    }));
}

export async function runDossierStepEntriesWithProvider(prepared: PreparedProviderStepEntries, request: Readonly<{
    boundary: ProviderEgressBoundary; provider: ProviderEgressProvider; consentId: string; sessionRef: string; signal?: AbortSignal;
}>): Promise<ProviderStepEntriesOutcome> {
    const outcome = await request.boundary.send({ prepared, consentId: request.consentId, sessionRef: request.sessionRef,
        provider: request.provider, signal: request.signal });
    if (outcome.kind === 'denied') return outcome;
    const receipt = (kind: ProviderStepEntriesReceipt['outcome']): ProviderStepEntriesReceipt => Object.freeze({
        schemaVersion: PROVIDER_STEP_ENTRIES_RECEIPT_SCHEMA, capability: 'dossier_step_entries', contractSchema: DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA,
        venue: 'cloud', provider: request.provider, model: outcome.model, dataClass: prepared.dataClass,
        sourceSha256: prepared.source.currentSourceSha256, fallbackCount: 0, outcome: kind,
        providerReceipt: outcome.kind === 'complete' ? outcome.receipt : null,
    });
    if (outcome.kind === 'failed') return { kind: 'provider_failed', sent: outcome.sent, receipt: receipt('provider_failed') };
    let json: unknown;
    try { json = JSON.parse(outcome.outputText); } catch {
        return { kind: 'response_invalid', error: 'not_json', receipt: receipt('response_invalid') };
    }
    let restored: unknown;
    try { restored = restoreResponse(readPreparedContent(prepared.handle), json); }
    catch { return { kind: 'response_discarded', receipt: receipt('response_discarded') }; }
    const parsed = parseDossierStepEntriesResponse(restored);
    if (!parsed.ok) return { kind: 'response_invalid', error: parsed.error, receipt: receipt('response_invalid') };
    const verification = verifyDossierStepEntries({
        map: prepared.source.map, currentSourceSha256: prepared.source.currentSourceSha256,
        response: parsed.response, verifiedDocumentDate: prepared.request.documentDate,
    });
    return { kind: 'verified', verification, receipt: receipt('verified') };
}
