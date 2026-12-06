import 'server-only';
import { createHash } from 'node:crypto';
import type { ProviderEgressAuditRecord } from '../ai-egress-audit';
import { readPreparedContent, type PreparedContentRead } from '../ai-preparation/preparation-core';
import type { RedactionRuntimeIdentity } from '../redaction-runtime-identity';
import { officialProviderComposition, officialProviderCredentialAvailable, executeOfficialProviderComposition, type OfficialProviderSources } from '../ai-providers/v2/official-provider-dispatch';
import type { ProviderOperationReceiptV2 } from '../ai-providers/v2/provider-operation-policy';
import { qualifiedOperationModel } from '../ai-providers/v2/provider-qualified-models';
import { ProviderEgressConsentError, type ProviderEgressConsentRegistry, type ProviderEgressDataClass } from './provider-egress-consent';
import type { ProviderEgressDenial } from './provider-egress-denials';
import type { ProviderEgressFunction, ProviderEgressProvider, ProviderEgressSettings } from './provider-egress-settings';

export type { ProviderEgressDenial } from './provider-egress-denials';
export type ProviderEgressOutcome =
    | Readonly<{ kind: 'denied'; code: ProviderEgressDenial }>
    | Readonly<{ kind: 'failed'; model: string; sent: boolean }>
    | Readonly<{ kind: 'complete'; model: string; outputText: string; receipt: ProviderOperationReceiptV2 }>;

export type ProviderEgressDependencies = Readonly<{
    readSettings(): Promise<ProviderEgressSettings>;
    readReadiness(prepared: Readonly<{ observed: RedactionRuntimeIdentity | null; recognizer: PreparedContentRead['recognizer']; dataClass: ProviderEgressDataClass }>):
        Readonly<{ evidenceDigest: string; assertUnchanged(): void }>;
    appendAudit(record: Readonly<{ payload: string; provider: ProviderEgressProvider; lane: ProviderEgressFunction;
        status: ProviderEgressAuditRecord['status']; entityCounts: Readonly<Record<string, number>>; reason?: ProviderEgressDenial }>): unknown;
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
            const audit = (status: ProviderEgressAuditRecord['status'], reason?: ProviderEgressDenial) => dependencies.appendAudit({ payload: read.payload,
                provider: request.provider, lane: request.functionId, status, entityCounts: read.entityCounts, ...(reason ? { reason } : {}) });
            const deny = (code: ProviderEgressDenial) => {
                try { audit('denied', code); } catch { return denied('audit_unavailable'); }
                return denied(code);
            };
            let settings: ProviderEgressSettings;
            try { settings = await dependencies.readSettings(); } catch { return deny('settings_unavailable'); }
            if (settings.functions[request.functionId]?.[request.provider] !== true) return deny('function_disabled');
            if (request.dataClass === 'redacted_clinical' && !settings.controllerDeclaration) return deny('controller_declaration_missing');
            const qualified = qualifiedOperationModel(request.provider, request.functionId);
            if (!qualified || !qualified.dataUses.includes(request.dataClass)) return deny('model_unqualified');
            if (!officialProviderCredentialAvailable(request.provider, request.functionId, dependencies.sources)) return deny('credential_missing');
            let readiness: ReturnType<ProviderEgressDependencies['readReadiness']>;
            try { readiness = dependencies.readReadiness({ observed: read.redactionIdentity, recognizer: read.recognizer, dataClass: request.dataClass }); } catch { return deny('redaction_evidence_denied'); }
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
            } catch { return deny('settings_changed'); }
            try { readiness.assertUnchanged(); } catch { return deny('redaction_evidence_changed'); }
            const composition = officialProviderComposition({ provider: request.provider, operation: request.functionId,
                dataClass: request.dataClass, consentRef,
                redactionReceiptSha256: createHash('sha256').update(`${readiness.evidenceDigest}\0${read.payloadSha256}`).digest('hex') },
            (name) => dependencies.sources.readEnv(name));
            if (!composition) return deny('model_unqualified');
            try { audit('allowed'); } catch { return denied('audit_unavailable'); }
            let sent = false;
            const sources = Object.freeze({ ...dependencies.sources, fetch: (url: string, init: RequestInit) => { sent = true; return dependencies.sources.fetch(url, init); } });
            let execution: Awaited<ReturnType<typeof executeOfficialProviderComposition>>;
            try {
                execution = await executeOfficialProviderComposition(composition, sources, input, request.outputSchema, request.signal);
            } catch {
                try { audit('failed'); } catch { return denied('audit_unavailable'); }
                return Object.freeze({ kind: 'failed', model: qualified.model, sent });
            }
            try { audit('completed'); } catch { return denied('audit_unavailable'); }
            return Object.freeze({ kind: 'complete', model: qualified.model, outputText: execution.outputText, receipt: execution.receipt });
        },
    });
}
export type ProviderEgressBoundary = ReturnType<typeof createProviderEgressBoundary>;
