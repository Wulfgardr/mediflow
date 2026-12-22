import 'server-only';
import { readAuthenticatedWebSession } from './server-auth';
import type { ServerSession } from './server-session';
import { hasAttestedLoopbackIngress } from './loopback-ingress.mjs';
import { isTrustedWebMutationRequest } from './request-transport';
import { archiveGenerationForSession } from './archive-session-generation';
import { verifyHostCredentials } from './host-credential-verification';

export type ReadWebSession = () => Promise<ServerSession | null>;

export async function requireAgentSettingsSession(request: Request, mutation: boolean, readSession: ReadWebSession = readAuthenticatedWebSession, requireJsonBody = true) {
    if (!hasAttestedLoopbackIngress(request) || request.headers.has('authorization') || (mutation && !isTrustedWebMutationRequest(request, requireJsonBody))) return null;
    const session = await readSession();
    if (!session || session.role !== 'admin' || session.authChannel !== 'web') return null;
    const generation = archiveGenerationForSession(session);
    if (!generation || (mutation && request.headers.get('x-mediflow-archive-generation') !== generation)) return null;
    return { session, generation };
}

export async function isCurrentAgentSettingsSession(request: Request, access: NonNullable<Awaited<ReturnType<typeof requireAgentSettingsSession>>>, readSession?: ReadWebSession) {
    const fresh = await requireAgentSettingsSession(request, true, readSession);
    return fresh?.session.id === access.session.id && fresh.session.userId === access.session.userId && fresh.generation === access.generation;
}

export async function verifyAgentSettingsPin(username: string, pin: string): Promise<string | null> {
    const result = await verifyHostCredentials({ username, pin });
    return result.kind === 'verified' ? result.account.id : null;
}
