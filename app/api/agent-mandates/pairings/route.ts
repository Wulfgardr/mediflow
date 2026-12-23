import { acceptsConfirmationPin } from '@/lib/security/pin-input';
import { isCurrentAgentSettingsSession, requireAgentSettingsSession, verifyAgentSettingsPin } from '@/lib/security/agent-settings-session';
import { createAgentPairingStore } from '@/lib/agent-pairing-store';
import { AgentMandateDenied } from '@/lib/agent-mandate-store';
import { openDbServer } from '@/lib/db-server';
import { readNativeNetworkJson } from '@/lib/native-network-json-body';

export const runtime = 'nodejs';
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request): Promise<Response> {
    try {
        if (!await requireAgentSettingsSession(request, false)) return reply({ code: 'PAIRING_APPROVAL_DENIED' }, 403);
        return reply(createAgentPairingStore(openDbServer()).pending());
    } catch { return reply({ code: 'PAIRING_APPROVAL_UNAVAILABLE' }, 503); }
}
export async function POST(request: Request): Promise<Response> {
    try {
        const current = await requireAgentSettingsSession(request, true);
        if (!current) return reply({ code: 'PAIRING_APPROVAL_DENIED' }, 403);
        const body = await readNativeNetworkJson(request, 1024, { signal: request.signal, deadline: performance.now() + 2000 }) as Record<string, unknown>;
        if (!body || typeof body.code !== 'string' || typeof body.mandateRef !== 'string' || typeof body.requestId !== 'string')
            return reply({ code: 'INVALID_INPUT' }, 400);
        const renewable = body.renewOnUnlock === true;
        if (Object.keys(body).sort().join(',') !== (renewable ? 'code,mandateRef,pin,renewOnUnlock,requestId' : 'code,mandateRef,requestId'))
            return reply({ code: 'INVALID_INPUT' }, 400);
        if (renewable) {
            if (!acceptsConfirmationPin(body.pin, request.headers, 'numeric')) return reply({ code: 'INVALID_INPUT' }, 400);
            if (await verifyAgentSettingsPin(current.session.username, body.pin) !== current.session.userId)
                return reply({ code: 'PAIRING_APPROVAL_DENIED' }, 403);
        }
        if (!await isCurrentAgentSettingsSession(request, current)) return reply({ code: 'PAIRING_APPROVAL_DENIED' }, 403);
        return reply(createAgentPairingStore(openDbServer()).approve(body.requestId, body.code, body.mandateRef,
            current.session.userId, current.generation, renewable));
    } catch (error) { return reply({ code: 'PAIRING_APPROVAL_DENIED' }, error instanceof AgentMandateDenied ? 403 : 503); }
}
