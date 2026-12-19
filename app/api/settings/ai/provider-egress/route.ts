import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { rehydrate } from '@/lib/ai-egress-gate';
import {
    changeProviderEgressSettings, prepareProviderEgress, PROVIDER_EGRESS_PROVIDERS, ProviderEgressError, providerEgressStatus,
    sendToProvider, SYNTHETIC_TRIAL_DOCUMENTS, syntheticTrialInput, type ProviderEgressSettingsChange,
} from '@/lib/ai-provider-egress/provider-egress';
import { apiFailure } from '@/lib/api-error-response';
import { parseDossierStepEntriesResponse } from '@/lib/domain/documents/dossier-step-entries-contract';
import { verifyDossierStepEntries } from '@/lib/domain/documents/dossier-step-entries-verifier';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { safeWriteAuditEventFromRequest } from '@/lib/security/audit';
import { isTrustedWebMutationRequest } from '@/lib/security/request-transport';
import { forbiddenResponse, requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { isWebAdminSession } from '@/lib/security/server-auth-policy';

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';
const FAILURE = 'Operazione non disponibile.';
type Session = NonNullable<Awaited<ReturnType<typeof requireSession>>>;

function json(value: unknown): NextResponse {
    const response = NextResponse.json(value);
    response.headers.set('Cache-Control', 'no-store');
    return response;
}

async function adminRequest(request: Request): Promise<Readonly<{ session: Session; body: Record<string, unknown> }> | NextResponse> {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (!isWebAdminSession(session)) return forbiddenResponse();
    if (!isTrustedWebMutationRequest(request)) return apiFailure('request_transport_invalid', FAILURE, 403);
    const denial = archiveWriteRequestDenial(request, session);
    if (denial) return denial;
    const body: unknown = await request.json().catch(() => null);
    if (!body || typeof body !== 'object' || Array.isArray(body)) return apiFailure('input_invalid', FAILURE, 400);
    return { session, body: Object.fromEntries(Object.entries(body)) };
}

const declared = (value: unknown) => typeof value === 'string' && /^[^\p{Cc}]{3,240}$/u.test(value.trim()) ? value.trim() : null;

function settingsChange(body: Record<string, unknown>): ProviderEgressSettingsChange | null {
    const provider = PROVIDER_EGRESS_PROVIDERS.find((item) => item === body.provider);
    const legalBasis = declared(body.legalBasis), processorAgreement = declared(body.processorAgreement), retention = declared(body.retention);
    switch (body.kind) {
        case 'provider': return provider && typeof body.enabled === 'boolean' ? { kind: 'provider', provider, enabled: body.enabled } : null;
        case 'declare': return legalBasis && processorAgreement && retention ? { kind: 'declare', declaration: { legalBasis, processorAgreement, retention } } : null;
        case 'withdraw': return { kind: 'withdraw' };
        default: return null;
    }
}

export async function GET(): Promise<NextResponse> {
    if (!await requireSession()) return unauthorizedResponse();
    return json(providerEgressStatus());
}

export async function PUT(request: Request): Promise<NextResponse> {
    const guarded = await adminRequest(request);
    if (guarded instanceof NextResponse) return guarded;
    const change = settingsChange(guarded.body);
    if (!change) return apiFailure('input_invalid', 'Ogni voce della dichiarazione deve avere da 3 a 240 caratteri.', 400);
    changeProviderEgressSettings(change);
    await safeWriteAuditEventFromRequest(request, guarded.session, {
        eventType: 'settings.updated', outcome: 'success', subjectType: 'settings', subjectRef: 'ai.provider_egress',
        redactedMetadata: { flags: change.kind === 'provider' ? [change.kind, `provider_${change.provider}`, change.enabled ? 'enabled' : 'disabled'] : [change.kind] },
    });
    return json(providerEgressStatus());
}

export async function POST(request: Request): Promise<NextResponse> {
    const guarded = await adminRequest(request);
    if (guarded instanceof NextResponse) return guarded;
    const { body, session } = guarded;
    const document = SYNTHETIC_TRIAL_DOCUMENTS.find((item) => item === body.document);
    const provider = PROVIDER_EGRESS_PROVIDERS.find((item) => item === body.provider);
    if (!document || !provider || (body.confirm !== undefined && typeof body.confirm !== 'string')) return apiFailure('input_invalid', FAILURE, 400);
    const trial = syntheticTrialInput(document);
    const egress = prepareProviderEgress({ provider, input: trial.input });
    if (egress.kind === 'denied') return json({ kind: 'denied', reason: egress.reason });
    if (typeof body.confirm !== 'string') {
        return json({ kind: 'preview', provider, model: egress.model, text: trial.input, bytes: Buffer.byteLength(egress.body, 'utf8'),
            sha256: createHash('sha256').update(egress.body, 'utf8').digest('hex') });
    }
    const audit = (outcome: 'success' | 'failure', reasonCode: string) => safeWriteAuditEventFromRequest(request, session, {
        eventType: 'ai.provider_probe.executed', outcome, subjectType: 'ai_review', subjectRef: null,
        redactedMetadata: { flags: ['dossier_step_entries', egress.kind, `provider_${provider}`], reasonCode },
    });
    try {
        const parsed = parseDossierStepEntriesResponse(JSON.parse(rehydrate(await sendToProvider(egress, body.confirm, request.signal), trial.restore)));
        if (!parsed.ok) throw new ProviderEgressError('response_invalid');
        const verification = verifyDossierStepEntries({ map: trial.map, currentSourceSha256: trial.map.sourceSha256, response: parsed.response, verifiedDocumentDate: null });
        await audit('success', 'complete');
        return json({ kind: 'verified', counts: verification.counts,
            entries: verification.entries.map((item) => ({ concept: item.entry.concept, outcome: item.outcome, doubts: item.doubts.map((doubt) => doubt.message) })) });
    } catch (error) {
        const code = error instanceof ProviderEgressError ? error.code : 'response_invalid';
        await audit('failure', code);
        return json({ kind: 'failed', code });
    }
}
