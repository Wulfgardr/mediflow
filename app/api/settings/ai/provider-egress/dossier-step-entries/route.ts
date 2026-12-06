import { NextResponse } from 'next/server';
import { apiFailure } from '@/lib/api-error-response';
import { providerEgressHost, providerEgressRedactionConfiguration } from '@/lib/ai-provider-egress/provider-egress-host';
import {
    auditProviderEgress, guardProviderEgressMutation, noStore, PROVIDER_EGRESS_FAILURE, sessionRef,
} from '@/lib/ai-provider-egress/provider-egress-http';
import { ProviderEgressConsentError, type ProviderEgressConsentDenial } from '@/lib/ai-provider-egress/provider-egress-consent';
import { isProviderEgressProvider, type ProviderEgressProvider } from '@/lib/ai-provider-egress/provider-egress-settings';
import { isSyntheticStepDocument, syntheticStepSource } from '@/lib/ai-provider-egress/synthetic-step-documents';
import {
    prepareDossierStepEntriesForProvider, runDossierStepEntriesWithProvider, type PreparedProviderStepEntries, type ProviderStepEntriesOutcome,
} from '@/lib/ai-providers/fabric/dossier-step-entries-provider-operation';
import { qualifiedOperationModel } from '@/lib/ai-providers/v2/provider-qualified-models';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

const CONFIRM_DENIALS: Readonly<Record<ProviderEgressConsentDenial, string>> = {
    consent_missing: 'L’anteprima non è più valida: preparane una nuova.',
    consent_expired: 'Il tempo per confermare è scaduto: prepara una nuova anteprima.',
    consent_mismatch: 'La conferma non corrisponde all’anteprima mostrata: preparane una nuova.',
    consent_used: 'Questa anteprima è già stata inviata: preparane una nuova.',
};

type Pending = { prepared: PreparedProviderStepEntries; provider: ProviderEgressProvider; sessionRef: string; timer: ReturnType<typeof setTimeout> };
const pending = new Map<string, Pending>();

function release(consentId: string): Pending | undefined {
    const entry = pending.get(consentId);
    if (!entry) return undefined;
    pending.delete(consentId);
    clearTimeout(entry.timer);
    providerEgressHost().consents.withdraw(consentId);
    void entry.prepared.close().catch(() => undefined);
    return entry;
}

function summary(outcome: ProviderStepEntriesOutcome) {
    if (outcome.kind === 'denied') return { outcome: 'denied', code: outcome.code };
    const receipt = { provider: outcome.receipt.provider, model: outcome.receipt.model, venue: outcome.receipt.venue,
        dataClass: outcome.receipt.dataClass, fallbackCount: outcome.receipt.fallbackCount };
    if (outcome.kind === 'provider_failed') return { outcome: outcome.kind, sent: outcome.sent, receipt };
    if (outcome.kind !== 'verified') return { outcome: outcome.kind, receipt };
    return { outcome: 'verified', receipt, counts: outcome.verification.counts,
        entries: outcome.verification.entries.map((item) => ({ kind: item.entry.kind, concept: item.entry.concept, status: item.entry.status,
            result: item.outcome, doubts: item.doubts.map((doubt) => doubt.message) })) };
}

async function prepare(request: Request, session: Parameters<typeof sessionRef>[0], body: Record<string, unknown>): Promise<NextResponse> {
    const provider = body.provider, document = body.document;
    if (!isProviderEgressProvider(provider) || !isSyntheticStepDocument(document)) return apiFailure('input_invalid', PROVIDER_EGRESS_FAILURE, 400);
    const model = qualifiedOperationModel(provider, 'dossier_step_entries')?.model;
    if (!model) return apiFailure('model_unqualified', PROVIDER_EGRESS_FAILURE, 409);
    let configuration;
    try { configuration = providerEgressRedactionConfiguration(); }
    catch {
        await auditProviderEgress(request, session, 'denied', 'redaction_unavailable', ['dossier_step_entries', `provider_${provider}`]);
        return apiFailure('redaction_unavailable', 'La pseudonimizzazione locale non è installata su questo Mac.', 409);
    }
    const prepared = await prepareDossierStepEntriesForProvider(syntheticStepSource(document), { configuration, signal: request.signal });
    if (prepared.kind !== 'prepared') return apiFailure(prepared.reason, 'Il testo da inviare non è stato preparato.', 409);
    const owner = sessionRef(session);
    const disclosure = providerEgressHost().consents.disclose({ sessionRef: owner, functionId: 'dossier_step_entries', provider, model,
        dataClass: prepared.dataClass, payloadSha256: prepared.preview.payloadSha256, payloadBytes: prepared.preview.payloadBytes });
    const timer = setTimeout(() => { release(disclosure.consentId); }, Math.max(0, disclosure.expiresAt - Date.now()));
    timer.unref?.();
    pending.set(disclosure.consentId, { prepared, provider, sessionRef: owner, timer });
    return noStore({ schemaVersion: 'mediflow.provider-egress-disclosure.v1', consentId: disclosure.consentId, revision: disclosure.revision,
        provider, model, dataClass: disclosure.dataClass, payloadSha256: disclosure.payloadSha256, payloadBytes: disclosure.payloadBytes,
        expiresAt: disclosure.expiresAt, preview: prepared.preview.text });
}

async function confirm(request: Request, session: Parameters<typeof sessionRef>[0], body: Record<string, unknown>): Promise<NextResponse> {
    if (typeof body.consentId !== 'string' || typeof body.revision !== 'string') return apiFailure('input_invalid', PROVIDER_EGRESS_FAILURE, 400);
    const owner = sessionRef(session);
    const entry = pending.get(body.consentId);
    if (!entry || entry.sessionRef !== owner) return apiFailure('consent_missing', CONFIRM_DENIALS.consent_missing, 409);
    const host = providerEgressHost();
    try { host.consents.grant(body.consentId, body.revision, owner); }
    catch (error) {
        release(body.consentId);
        const code = error instanceof ProviderEgressConsentError ? error.code : 'consent_missing';
        await auditProviderEgress(request, session, 'denied', code, ['dossier_step_entries', `provider_${entry.provider}`, entry.prepared.dataClass]);
        return apiFailure(code, CONFIRM_DENIALS[code], 409);
    }
    try {
        const outcome = await runDossierStepEntriesWithProvider(entry.prepared, { boundary: host.boundary, provider: entry.provider,
            consentId: body.consentId, sessionRef: owner, signal: request.signal });
        const result = summary(outcome);
        await auditProviderEgress(request, session, outcome.kind === 'verified' ? 'success' : outcome.kind === 'denied' ? 'denied' : 'failure',
            outcome.kind === 'denied' ? outcome.code : outcome.kind, ['dossier_step_entries', `provider_${entry.provider}`, entry.prepared.dataClass]);
        return noStore({ schemaVersion: 'mediflow.provider-egress-result.v1', ...result });
    } finally { release(body.consentId); }
}

export async function POST(request: Request): Promise<NextResponse> {
    const guarded = await guardProviderEgressMutation(request);
    if (guarded instanceof NextResponse) return guarded;
    const { session, body } = guarded;
    if (body.action === 'prepare') return prepare(request, session, body);
    if (body.action === 'confirm') return confirm(request, session, body);
    if (body.action === 'cancel' && typeof body.consentId === 'string') {
        const entry = pending.get(body.consentId);
        if (entry && entry.sessionRef === sessionRef(session)) release(body.consentId);
        return noStore({ schemaVersion: 'mediflow.provider-egress-result.v1', outcome: 'cancelled' });
    }
    return apiFailure('input_invalid', PROVIDER_EGRESS_FAILURE, 400);
}
