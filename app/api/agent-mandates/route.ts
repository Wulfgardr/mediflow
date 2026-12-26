import { createAgentMandateHttp } from '@/lib/security/agent-mandate-http';
import { readAuthenticatedWebSession } from '@/lib/security/server-auth';
import { verifyAgentSettingsPin } from '@/lib/security/agent-settings-session';
import { createAgentMandateStore } from '@/lib/agent-mandate-store';
import { createAgentRegistrationStore } from '@/lib/agent-registration-store';
import { createAgentLocalKitStore } from '@/lib/agent-local-kit-store';
import { disconnectLocalKit } from '@/lib/security/agent-local-kit-http';
import { logServerWarning } from '@/lib/server-error-log';
import { openDbServer } from '@/lib/db-server';

export const runtime = 'nodejs';
const handlers = createAgentMandateHttp({
    session: readAuthenticatedWebSession,
    verifyPin: verifyAgentSettingsPin,
    list: actorRef => createAgentRegistrationStore(openDbServer()).listOneOffMandates(actorRef),
    store: () => createAgentMandateStore(openDbServer()),
    revoke(id, actorRef, generation, agents) {
        const database = openDbServer(), kit = createAgentLocalKitStore(database);
        createAgentRegistrationStore(database).revokeMandate(id, actorRef, generation, agents);
        try {
            return kit.status(actorRef).cleanupPending === true && !disconnectLocalKit(kit, actorRef, generation);
        } catch (error) { logServerWarning('Mandate revoked, kit cleanup incomplete', error); return true; }
    },
});
export const { GET, POST, DELETE } = handlers;
