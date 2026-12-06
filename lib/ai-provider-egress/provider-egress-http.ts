import 'server-only';
import { createHash } from 'node:crypto';
import { NextResponse } from 'next/server';
import { apiFailure } from '../api-error-response';
import { archiveWriteRequestDenial } from '../security/archive-write-request';
import { safeWriteAuditEventFromRequest } from '../security/audit';
import { isTrustedWebMutationRequest } from '../security/request-transport';
import { requireSession, unauthorizedResponse, forbiddenResponse } from '../security/server-auth';
import { isWebAdminSession } from '../security/server-auth-policy';

export type ProviderEgressSession = NonNullable<Awaited<ReturnType<typeof requireSession>>>;
declare const PROOF: unique symbol;
export type ProviderEgressSessionProof = Readonly<{ [PROOF]: true }>;
export const PROVIDER_EGRESS_FAILURE = 'Operazione non disponibile.';
const proofs = new WeakMap<object, string>();

export function noStore(value: unknown, status = 200): NextResponse {
    const response = NextResponse.json(value, { status });
    response.headers.set('Cache-Control', 'no-store');
    return response;
}

export function sessionRef(session: ProviderEgressSession): string {
    return createHash('sha256').update(`provider-egress\0${session.id}\0${session.userId}`).digest('hex');
}

export async function readJsonBody(request: Request): Promise<Record<string, unknown> | null> {
    try {
        const value: unknown = await request.json();
        return value && typeof value === 'object' && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype
            ? value as Record<string, unknown> : null;
    } catch { return null; }
}

/** The session reference of a proof issued by guardProviderEgressMutation; null for anything else, copies included. */
export function provenSessionRef(proof: unknown): string | null {
    return typeof proof === 'object' && proof !== null ? proofs.get(proof) ?? null : null;
}

/** Admin web session, trusted transport, archive writable; re-read after the body await. Only then it issues the session proof. */
export async function guardProviderEgressMutation(request: Request): Promise<Readonly<{
    session: ProviderEgressSession; body: Record<string, unknown>; proof: ProviderEgressSessionProof;
}> | NextResponse> {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (!isWebAdminSession(session)) return forbiddenResponse();
    if (!isTrustedWebMutationRequest(request)) return apiFailure('request_transport_invalid', PROVIDER_EGRESS_FAILURE, 403);
    const body = await readJsonBody(request);
    if (!body) return apiFailure('input_invalid', PROVIDER_EGRESS_FAILURE, 400);
    const current = await requireSession();
    if (!current || !isWebAdminSession(current) || current.id !== session.id || current.userId !== session.userId) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, current);
    if (archiveDenial) return archiveDenial;
    const proof = Object.freeze(Object.create(null) as object);
    proofs.set(proof, sessionRef(current));
    return { session: current, body, proof: proof as ProviderEgressSessionProof };
}

export async function auditProviderEgress(request: Request, session: ProviderEgressSession, outcome: 'success' | 'failure' | 'denied',
    reasonCode: string, flags: readonly string[], eventType: 'ai.provider_egress.executed' | 'ai.provider_egress.settings_changed' = 'ai.provider_egress.executed'): Promise<void> {
    await safeWriteAuditEventFromRequest(request, session, {
        eventType, outcome, subjectType: eventType === 'ai.provider_egress.executed' ? 'ai_review' : 'settings', subjectRef: null,
        redactedMetadata: { flags: [...flags], reasonCode },
    }, '[MediFlow] Provider egress audit write failed:');
}
