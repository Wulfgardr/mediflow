import 'server-only';
import { isCurrentAgentSettingsSession, requireAgentSettingsSession, type ReadWebSession } from './agent-settings-session';
import { AgentMandateDenied } from '../agent-mandate-store';
import { LocalKitReferenceUnavailable, type createAgentLocalKitStore } from '../agent-local-kit-store';
import { readNativeNetworkJson } from '../native-network-json-body';
import {
    AGENT_PATIENT_CONTEXT_MAX_BYTES,
    parseAgentPatientContextRequest,
} from '../agent-local-kit-context-contract';
import { pseudonymizeAgentPatientContext } from '../agent-local-kit-context-pseudonymization';
import {
    clearLocalKitPatientContexts,
    listLocalKitPatientContexts,
    LocalKitPathError,
} from './agent-local-kit-files';

type Sources = {
    session: ReadWebSession;
    store(): ReturnType<typeof createAgentLocalKitStore>;
};

const reply = (value: unknown, status = 200) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });
const denied = (status = 403, code = 'AGENT_LOCAL_KIT_DENIED') => reply({ code, error: 'Contesto agente non disponibile.' }, status);

function readContextSummaries(status: { kitPath: string; kitPathConfigured: boolean; connected: boolean }) {
    try {
        return listLocalKitPatientContexts(status.kitPath);
    } catch (error) {
        if (error instanceof LocalKitPathError && !status.connected && !status.kitPathConfigured) return [];
        throw error;
    }
}

export function createAgentLocalKitContextHttp(sources: Sources) {
    return {
        GET: async (request: Request): Promise<Response> => {
            try {
                const access = await requireAgentSettingsSession(request, false, sources.session);
                if (!access) return denied(401);
                const status = sources.store().status(access.session.userId);
                const items = readContextSummaries(status);
                return reply({
                    connected: status.connected,
                    active: status.active,
                    count: items.length,
                    items,
                });
            } catch {
                return denied(503, 'LOCAL_KIT_CONTEXT_UNAVAILABLE');
            }
        },
        POST: async (request: Request): Promise<Response> => {
            try {
                const access = await requireAgentSettingsSession(request, true, sources.session);
                if (!access) return denied(403);
                const store = sources.store();
                const status = store.status(access.session.userId);
                if (!status.connected || !status.active) return denied(403, 'LOCAL_KIT_INACTIVE');
                const body = await readNativeNetworkJson(request, AGENT_PATIENT_CONTEXT_MAX_BYTES + 8192, {
                    signal: request.signal,
                    deadline: performance.now() + 2000,
                });
                const parsed = parseAgentPatientContextRequest(body);
                if (!parsed) return denied(400, 'INVALID_INPUT');
                const released = pseudonymizeAgentPatientContext(parsed.context, parsed.identity);
                if (!await isCurrentAgentSettingsSession(request, access, sources.session)) return denied(403);
                const freshStatus = store.status(access.session.userId);
                if (!freshStatus.connected || !freshStatus.active || freshStatus.kitPath !== status.kitPath
                    || freshStatus.agentRef !== status.agentRef) {
                    return denied(403, 'LOCAL_KIT_INACTIVE');
                }
                const receipt = store.exportContext(released, parsed.identity.taxCode, access.session.userId, access.generation, freshStatus);
                return reply({ status: 'exported', ...receipt }, 201);
            } catch (error) {
                if (error instanceof LocalKitReferenceUnavailable) return denied(409, 'LOCAL_KIT_RECONNECT');
                if (error instanceof LocalKitPathError) return denied(400, error.code);
                return denied(error instanceof AgentMandateDenied ? 403 : 503);
            }
        },
        DELETE: async (request: Request): Promise<Response> => {
            try {
                const access = await requireAgentSettingsSession(request, true, sources.session, false);
                if (!access) return denied(403);
                const store = sources.store();
                const { removed, failed } = clearLocalKitPatientContexts(store.readKitPath());
                if (failed > 0) return reply({ code: 'LOCAL_KIT_CONTEXT_CLEAR_INCOMPLETE', removed, failed }, 503);
                store.recordContextAudit('agent.context.cleared', access.session.userId, 'all', access.generation);
                return reply({ status: 'cleared', removed });
            } catch (error) {
                return error instanceof AgentMandateDenied ? denied(403) : denied(503, 'LOCAL_KIT_CONTEXT_UNAVAILABLE');
            }
        },
    };
}
