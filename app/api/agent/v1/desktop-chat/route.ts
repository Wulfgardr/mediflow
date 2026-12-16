import { openDbServer } from '@/lib/db-server';
import { DESKTOP_CHANNELS } from '@/packages/aip/src/desktop-chat-channel';
import { withAuthenticatedAgentTransaction, requireNonBrowserAgentRequest, requireAgentLoopbackContext } from '@/lib/security/agent-channel';
import { desktopAgentCall, reportDesktopResult } from '@/lib/security/desktop-chat-owner-port';
import { desktopFrame, desktopBody, desktopDenied } from '@/lib/security/desktop-chat-agent-http';

export const runtime = 'nodejs';
export async function POST(request: Request) {
    try {
        requireAgentLoopbackContext(request);
        requireNonBrowserAgentRequest(request, true);
        const { host, channel, command } = desktopFrame.parse(await desktopBody(request));
        const op = DESKTOP_CHANNELS[host.host].scope;
        const database = openDbServer();
        const result = withAuthenticatedAgentTransaction(database, request, op, principal => {
            const permitted = () => {
                try { return withAuthenticatedAgentTransaction(openDbServer(), request, op, p => p.agentRef === principal.agentRef
                    && p.mandateRef === principal.mandateRef && p.archiveGeneration === principal.archiveGeneration
                    && p.modelProvider === host.provider && p.allowsClinicalEgress === true); }
                catch { return false; }
            };
            return desktopAgentCall(database, principal, host, channel, command, permitted, request.signal);
        });
        if (result instanceof Response) return result;
        if (command.tool !== 'start') {
            if ('projection' in result) reportDesktopResult(command.args.request, 'read');
            else if (result.status === 'deposited') reportDesktopResult(command.args.request, 'deposited');
        }
        return Response.json(result, { headers: { 'Cache-Control': 'no-store' } });
    } catch { return desktopDenied(); }
}
