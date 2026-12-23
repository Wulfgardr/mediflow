import { createAgentMandateHttp } from '@/lib/security/agent-mandate-http';
import { readAuthenticatedWebSession } from '@/lib/security/server-auth';
import { verifyAgentSettingsPin } from '@/lib/security/agent-settings-session';
import { createAgentMandateStore } from '@/lib/agent-mandate-store';
import { createAgentRegistrationStore } from '@/lib/agent-registration-store';
import { openDbServer } from '@/lib/db-server';

export const runtime = 'nodejs';
const handlers = createAgentMandateHttp({
    session: readAuthenticatedWebSession,
    verifyPin: verifyAgentSettingsPin,
    list: actorRef => createAgentRegistrationStore(openDbServer()).listOneOffMandates(actorRef),
    store: () => createAgentMandateStore(openDbServer()),
});
export const { GET, POST, DELETE } = handlers;
