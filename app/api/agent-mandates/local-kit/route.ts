import { createAgentLocalKitHttp } from '@/lib/security/agent-local-kit-http';
import { readAuthenticatedWebSession } from '@/lib/security/server-auth';
import { verifyAgentSettingsPin } from '@/lib/security/agent-settings-session';
import { createAgentLocalKitStore } from '@/lib/agent-local-kit-store';
import { openDbServer } from '@/lib/db-server';

export const runtime = 'nodejs';
const handlers = createAgentLocalKitHttp({
    session: readAuthenticatedWebSession,
    verifyPin: verifyAgentSettingsPin,
    store: () => createAgentLocalKitStore(openDbServer()),
});
export const { GET, PUT, POST, DELETE } = handlers;
