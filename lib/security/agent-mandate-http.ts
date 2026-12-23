import { acceptsConfirmationPin } from '@/lib/security/pin-input';
import 'server-only';
import { isCurrentAgentSettingsSession, requireAgentSettingsSession, type ReadWebSession } from './agent-settings-session';
import { validMandateInput } from '../agent-mandate-contract';
import { AgentMandateDenied, type createAgentMandateStore } from '../agent-mandate-store';
import { readNativeNetworkJson } from '../native-network-json-body';

type Sources = {
    session: ReadWebSession;
    verifyPin(username: string, pin: string): Promise<string | null>;
    list?(actorRef: string): ReturnType<ReturnType<typeof createAgentMandateStore>['list']>;
    store(): ReturnType<typeof createAgentMandateStore>;
};
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const denied = (status = 403) => reply({ code: 'AGENT_MANDATE_DENIED', error: 'Mandato non disponibile.' }, status);
export function createAgentMandateHttp(sources: Sources) {
    const admitted = (request: Request, mutation: boolean) => requireAgentSettingsSession(request, mutation, sources.session);
    return {
        GET: async (request: Request): Promise<Response> => {
            try {
                const actorRef = (await admitted(request, false))?.session.userId;
                return actorRef ? reply(sources.list ? sources.list(actorRef) : sources.store().list(actorRef)) : denied(401);
            } catch { return denied(503); }
        },
        POST: async (request: Request): Promise<Response> => {
            try {
                const access = await admitted(request, true);
                if (!access) return denied();
                const value = await readNativeNetworkJson(request, 8192, { signal: request.signal, deadline: performance.now() + 2000 }) as Record<string, unknown>;
                if (!value || Object.keys(value).sort().join(',') !== 'mandate,pin' || !validMandateInput(value.mandate)
                    || !acceptsConfirmationPin(value.pin, request.headers, 'numeric')) return denied(400);
                const publicKey = await crypto.subtle.importKey('raw', Uint8Array.from(atob(value.mandate.publicKey), byte => byte.charCodeAt(0)),
                    { name: 'ECDH', namedCurve: 'P-256' }, false, []);
                if (publicKey.type !== 'public') return denied(400);
                const { session, generation } = access;
                const verified = await sources.verifyPin(session.username, value.pin);
                if (verified !== session.userId || !await isCurrentAgentSettingsSession(request, access, sources.session)) return denied();
                return reply(sources.store().create(value.mandate, session.userId, generation), 201);
            } catch (error) { return denied(error instanceof AgentMandateDenied ? 403 : 503); }
        },
        DELETE: async (request: Request): Promise<Response> => {
            try {
                const access = await admitted(request, true);
                if (!access) return denied();
                const value = await readNativeNetworkJson(request, 512, { signal: request.signal, deadline: performance.now() + 2000 }) as Record<string, unknown>;
                if (!value || Object.keys(value).join(',') !== 'id' || typeof value.id !== 'string') return denied(400);
                sources.store().revoke(value.id, access.session.userId, access.generation);
                return reply({ status: 'revoked' });
            } catch (error) { return denied(error instanceof AgentMandateDenied ? 403 : 503); }
        },
    };
}
