import { openDbServer } from '@/lib/db-server';
import { withAuthenticatedAgentTransaction, requireNonBrowserAgentRequest, requireAgentLoopbackContext } from '@/lib/security/agent-channel';
import { desktopAgentCall, desktopNotice } from '@/lib/security/desktop-chat-owner-port';
import { desktopFrame, desktopBody, desktopDenied } from '@/lib/security/desktop-chat-agent-http';

export const runtime = 'nodejs';
export async function POST(request: Request) {
    try {
        requireAgentLoopbackContext(request);
        requireNonBrowserAgentRequest(request, true);
        const { host, channel, command, op } = desktopFrame.parse(await desktopBody(request));
        const database = openDbServer();
        const { result, notify } = withAuthenticatedAgentTransaction(database, request, op, principal => {
            const permitted = () => {
                try { return withAuthenticatedAgentTransaction(openDbServer(), request, op, p => p.agentRef === principal.agentRef
                    && p.mandateRef === principal.mandateRef && p.archiveGeneration === principal.archiveGeneration
                    && p.modelProvider === host.provider && p.allowsClinicalEgress === true); }
                catch { return false; }
            };
            const result = desktopAgentCall(database, principal, host, channel, command, permitted, request.signal);
            return { result, notify: desktopNotice(command, result) };
        });
        notify?.();
        if (result instanceof Response) return result;
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    } catch { return desktopDenied(); }
}
