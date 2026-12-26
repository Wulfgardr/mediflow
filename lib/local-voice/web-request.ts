import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { requireSession } from '@/lib/security/server-auth';
import { mintResourcePort, registerPrivateResource, releaseResourcePort } from '@/lib/security/web-auth-lifecycle-owner-adapter';
import type { LocalVoiceReply, VoiceRegistration } from './web-bridge';

import { LOCAL_VOICE_VISIT_HEADER, localVoiceHost, voiceVisitId, type VoiceVisit } from './visit';

const NO_STORE = { 'Cache-Control': 'no-store' };

export function voiceReply({ status, body }: LocalVoiceReply): Response {
    return status === 204 ? new Response(null, { status, headers: NO_STORE }) : Response.json(body, { status, headers: NO_STORE });
}

/** The microphone and the service live on this computer: only the local page of a Web session reaches them. */
function localPageRequest(request: Request, mutation: boolean): boolean {
    try {
        const url = new URL(request.url);
        const host = request.headers.get('host');
        const visible = host === null ? url : new URL(`${url.protocol}//${host}`);
        if (!localVoiceHost(url.hostname) || !localVoiceHost(visible.hostname) || (host !== null && visible.host !== host)) return false;
        if (request.headers.get('sec-fetch-site') !== 'same-origin') return false;
        return !mutation || request.headers.get('origin') === visible.origin;
    } catch { return false; }
}

export async function localVoiceCaller(request: Request): Promise<{ session: string; onRetire: VoiceRegistration } | Response> {
    const mutation = request.method !== 'GET' && request.method !== 'HEAD';
    const session = await requireSession().catch(() => null);
    if (!session) return voiceReply({ status: 401, body: { error: 'unauthorized' } });
    if (session.authChannel !== 'web' || !localPageRequest(request, mutation)) return voiceReply({ status: 403, body: { error: 'denied' } });
    const denial = mutation && archiveWriteRequestDenial(request, session);
    if (denial) return denial;
    const onRetire: VoiceRegistration = dispose => {
        const port = mintResourcePort(session);
        if (!port) return null;
        if (!registerPrivateResource(port, dispose)) {
            releaseResourcePort(port);
            return null;
        }
        const remaining = session.expiresAt - Date.now();
        const expiry = remaining <= 2_147_483_647 ? setTimeout(dispose, remaining).unref() : undefined;
        return () => {
            clearTimeout(expiry);
            queueMicrotask(() => releaseResourcePort(port));
        };
    };
    return { session: session.id, onRetire };
}

export async function localVoiceVisitCaller(request: Request): Promise<VoiceVisit & { onRetire: VoiceRegistration } | Response> {
    const caller = await localVoiceCaller(request);
    if (caller instanceof Response) return caller;
    const visit = request.headers.get(LOCAL_VOICE_VISIT_HEADER);
    return voiceVisitId(visit) ? { ...caller, visit } : voiceReply({ status: 400, body: { error: 'visit' } });
}
