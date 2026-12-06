import 'server-only';
import { createHash } from 'node:crypto';
import type { ProviderEgressAuditRecord } from '../ai-egress-audit';
import { readPreparedContent, type PreparedContentRead } from '../ai-preparation/preparation-core';
import type { RedactionRuntimeIdentity } from '../redaction-runtime-identity';
import { officialProviderComposition, executeOfficialProviderComposition, type OfficialProviderSources } from '../ai-providers/v2/official-provider-dispatch';
import type { ProviderOperationReceiptV2 } from '../ai-providers/v2/provider-operation-policy';
import { qualifiedOperationModel } from '../ai-providers/v2/provider-qualified-models';
import { ProviderEgressConsentError, type ProviderEgressConsentRegistry, type ProviderEgressDataClass } from './provider-egress-consent';
import type { ProviderEgressFunction, ProviderEgressProvider, ProviderEgressSettings } from './provider-egress-settings';

export type ProviderEgressDenial =
    | 'preparation_invalid' | 'function_disabled' | 'controller_declaration_missing' | 'model_unqualified'
    | 'redaction_evidence_denied' | 'consent_missing' | 'consent_expired' | 'consent_mismatch'
    | 'consent_used' | 'payload_changed' | 'settings_changed' | 'audit_unavailable';
export type ProviderEgressOutcome =
    | Readonly<{ kind: 'denied'; code: ProviderEgressDenial }>
    | Readonly<{ kind: 'failed'; model: string }>
    | Readonly<{ kind: 'complete'; model: string; outputText: string; receipt: ProviderOperationReceiptV2 }>;

export type ProviderEgressDependencies = Readonly<{
    readSettings(): Promise<ProviderEgressSettings>;
    readReadiness(observed: RedactionRuntimeIdentity | null): Readonly<{ evidenceDigest: string; assertUnchanged(): void }>;
    appendAudit(record: Readonly<{ payload: string; provider: ProviderEgressProvider; lane: ProviderEgressFunction;
        status: ProviderEgressAuditRecord['status']; entityCounts: Readonly<Record<string, number>> }>): unknown;
    consents: ProviderEgressConsentRegistry;
    sources: OfficialProviderSources;
}>;
export type ProviderEgressRequest = Readonly<{
    prepared: object; consentId: string; sessionRef: string;
    functionId: ProviderEgressFunction; provider: ProviderEgressProvider; dataClass: ProviderEgressDataClass;
    outputSchema: Readonly<Record<string, unknown>>; signal?: AbortSignal;
}>;

const denied = (code: ProviderEgressDenial): ProviderEgressOutcome => Object.freeze({ kind: 'denied', code });

function preparedInput(read: PreparedContentRead): string | null {
    const content = read.content as Readonly<{ input?: unknown }>;
    return Object.keys(content).length === 1 && typeof content.input === 'string' && content.input ? content.input : null;
}

/** The only egress for prepared content towards an official provider API. A positive
 * result of each check is evidence for this request only, never a reusable grant. */
export function createProviderEgressBoundary(dependencies: ProviderEgressDependencies) {
    return Object.freeze({
        async send(request: ProviderEgressRequest): Promise<ProviderEgressOutcome> {
            let read: PreparedContentRead;
            try { read = readPreparedContent(request.prepared); } catch { return denied('preparation_invalid'); }
            const input = preparedInput(read);
            if (!input) return denied('preparation_invalid');
            const audit = (status: ProviderEgressAuditRecord['status']) => dependencies.appendAudit({ payload: read.payload,
                provider: request.provider, lane: request.functionId, status, entityCounts: read.entityCounts });
            const deny = (code: ProviderEgressDenial) => {
                try { audit('denied'); } catch { return denied(code); }
                return denied(code);
            };
            let settings: ProviderEgressSettings;
            try { settings = await dependencies.readSettings(); } catch { return deny('function_disabled'); }
            if (settings.functions[request.functionId]?.[request.provider] !== true) return deny('function_disabled');
            if (request.dataClass === 'redacted_clinical' && !settings.controllerDeclaration) return deny('controller_declaration_missing');
            if (request.dataClass !== 'redacted_clinical' && request.dataClass !== 'synthetic_nonclinical') return deny('controller_declaration_missing');
            const qualified = qualifiedOperationModel(request.provider, request.functionId);
            if (!qualified || !qualified.dataUses.includes(request.dataClass)) return deny('model_unqualified');
            let readiness: ReturnType<ProviderEgressDependencies['readReadiness']>;
            try { readiness = dependencies.readReadiness(read.redactionIdentity); } catch { return deny('redaction_evidence_denied'); }
            let consentRef: string;
            try {
                consentRef = dependencies.consents.claim(request.consentId, { sessionRef: request.sessionRef, functionId: request.functionId,
                    provider: request.provider, model: qualified.model, dataClass: request.dataClass,
                    payloadSha256: read.payloadSha256, payloadBytes: read.payloadBytes });
            } catch (error) { return deny(error instanceof ProviderEgressConsentError ? error.code : 'consent_missing'); }
            try {
                const current = readPreparedContent(request.prepared);
                if (current.payloadSha256 !== read.payloadSha256 || preparedInput(current) !== input) return deny('payload_changed');
            } catch { return deny('payload_changed'); }
            try {
                const again = await dependencies.readSettings();
                if (again.revision !== settings.revision) return deny('settings_changed');
                readiness.assertUnchanged();
            } catch { return deny('settings_changed'); }
            const composition = officialProviderComposition({ provider: request.provider, operation: request.functionId,
                dataClass: request.dataClass, consentRef,
                redactionReceiptSha256: createHash('sha256').update(`${readiness.evidenceDigest}\0${read.payloadSha256}`).digest('hex') },
            (name) => dependencies.sources.readEnv(name));
            if (!composition) return deny('model_unqualified');
            try { audit('allowed'); } catch { return denied('audit_unavailable'); }
            let execution: Awaited<ReturnType<typeof executeOfficialProviderComposition>>;
            try {
                execution = await executeOfficialProviderComposition(composition, dependencies.sources, input, request.outputSchema, request.signal);
            } catch {
                try { audit('failed'); } catch { return denied('audit_unavailable'); }
                return Object.freeze({ kind: 'failed', model: qualified.model });
            }
            try { audit('completed'); } catch { return denied('audit_unavailable'); }
            return Object.freeze({ kind: 'complete', model: qualified.model, outputText: execution.outputText, receipt: execution.receipt });
        },
    });
}
export type ProviderEgressBoundary = ReturnType<typeof createProviderEgressBoundary>;
