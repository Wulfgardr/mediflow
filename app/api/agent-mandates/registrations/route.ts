import { requireAgentSettingsSession } from '@/lib/security/agent-settings-session';
import { disconnectLocalKit } from '@/lib/security/agent-local-kit-http';
import { createAgentLocalKitStore } from '@/lib/agent-local-kit-store';
import { isAgentId } from '@/lib/agent-cassette-crypto';
import { pendingAgentVisitCount } from '@/lib/agent-cassette-queue';
import { createAgentRegistrationStore, PendingAgentVisitsChanged } from '@/lib/agent-registration-store';
import { AgentMandateDenied } from '@/lib/agent-mandate-store';
import { openDbServer } from '@/lib/db-server';
import { readNativeNetworkJson } from '@/lib/native-network-json-body';

export const runtime = 'nodejs';
const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export async function GET(request: Request): Promise<Response> {
    try {
        const access = await requireAgentSettingsSession(request, false);
        if (!access) return reply({ code: 'AGENT_REGISTRATION_DENIED' }, 403);
        const database = openDbServer();
        const params = new URL(request.url).searchParams;
        const store = createAgentRegistrationStore(database);
        if (params.get('view') === 'permissions') return reply(store.permissions(access.session.userId, access.generation));
        const id = params.get('pendingVisits');
        if (id === null) return reply(store.list(access.session.userId));
        if (!isAgentId(id)) return reply({ code: 'INVALID_INPUT' }, 400);
        return reply({ pendingVisits: pendingAgentVisitCount(database, access.session.userId, access.generation, id) });
    } catch { return reply({ code: 'AGENT_REGISTRATION_UNAVAILABLE' }, 503); }
}

export async function DELETE(request: Request): Promise<Response> {
    try {
        const body = await readNativeNetworkJson(request, 128, { signal: request.signal, deadline: performance.now() + 2000 }) as Record<string, unknown>;
        if (!body || !isAgentId(body.id) || Object.keys(body).some(key => key !== 'id' && key !== 'pendingVisits')
            || (body.pendingVisits !== undefined && (typeof body.pendingVisits !== 'number' || !Number.isSafeInteger(body.pendingVisits) || body.pendingVisits < 0))) {
            return reply({ code: 'INVALID_INPUT' }, 400);
        }
        const access = await requireAgentSettingsSession(request, true);
        if (!access) return reply({ code: 'AGENT_REGISTRATION_DENIED' }, 403);
        const database = openDbServer();
        const kit = createAgentLocalKitStore(database);
        if (kit.status(access.session.userId).agentRef === body.id) {
            const complete = disconnectLocalKit(kit, access.session.userId, access.generation, body.id, body.pendingVisits);
            return reply(complete ? { status: 'revoked' } : { status: 'revoked', cleanupPending: true });
        }
        createAgentRegistrationStore(database).revoke(body.id, access.session.userId, access.generation, body.pendingVisits);
        return reply({ status: 'revoked' });
    } catch (error) {
        if (error instanceof PendingAgentVisitsChanged) return reply({ code: 'PENDING_VISITS_CHANGED' }, 409);
        return reply({ code: 'AGENT_REGISTRATION_DENIED' }, error instanceof AgentMandateDenied ? 403 : 503);
    }
}
