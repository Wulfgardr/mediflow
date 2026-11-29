import { readAuthenticatedWebSession } from '@/lib/security/server-auth';
import { hasAttestedLoopbackIngress } from '@/lib/security/loopback-ingress.mjs';
import { isTrustedWebMutationRequest } from '@/lib/security/request-transport';
import { openProfileChatAliasChannel } from '@/lib/security/profile-chat-aliases';

export const runtime = 'nodejs';

export async function POST(request: Request) {
    const deny = () => new Response(null, { status: 403, headers: { 'Cache-Control': 'no-store' } });
    if (!hasAttestedLoopbackIngress(request) || !isTrustedWebMutationRequest(request, false)
        || request.headers.has('authorization')) return deny();
    if (Number(request.headers.get('content-length')) > 0 || request.headers.has('transfer-encoding')) return deny();
    const session = await readAuthenticatedWebSession();
    if (!session) return deny();
    return openProfileChatAliasChannel(session, request.signal);
}
