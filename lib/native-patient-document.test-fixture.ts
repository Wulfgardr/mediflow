import { observeNativeDocumentContext } from './security/native-document-context';
import type { dbServer } from './db-server';
import type { NetworkWriteContext } from './network-write-context';
import { prepareNetworkPatientCommitGuard } from './network-patient-commit-authority';
import { archiveGenerationForSession } from './security/archive-session-generation';
import { serverSessions } from './security/web-auth-lifecycle-owner-adapter';
import { verifyHostCredentials } from './security/host-credential-verification';
import type { PairedNativeSession } from './security/paired-native-session';
import type { PatientDocumentCreateHost } from './patient-document-create-command';
import { createPatientDocumentIntake } from './native-patient-document';

const CAPABILITIES = ['network.replica.write-patient-lifecycle', 'network.replica.write-documents', 'network.replica.readonly-documents'] as const;
const deny = (): never => { throw new Error('Native patient document denied'); };
function paired(session: NetworkWriteContext["session"]): session is PairedNativeSession { return session.authChannel === 'native'; }
function nativeHost(database: typeof dbServer) {
    return async (context: NetworkWriteContext): Promise<PatientDocumentCreateHost> => {
        const session = context.session;
        if (!paired(session) || session.role !== 'admin') return deny();
        const lifecycle = observeNativeDocumentContext(context.session, context.scopeAmbulatoryId);
        const guard = await prepareNetworkPatientCommitGuard(context, CAPABILITIES);
        const result: PatientDocumentCreateHost = {
            session: context.session, actorRef: context.session.userId, ambulatoryId: context.scopeAmbulatoryId,
            archiveGeneration: archiveGenerationForSession(context.session) ?? deny(), epoch: lifecycle.epoch, surface: 'native', pairedClientId: context.pairedClient.clientId,
            assertCurrent: tx => {
                if (!lifecycle.current() || guard(tx)) {
                    lifecycle.retire();
                    deny();
                }
            },
            confirm: async pin => (await verifyHostCredentials({ username: session.username, pin })).kind === 'verified',
            retain(dispose) {
                const port = serverSessions.mintNativeSessionResourcePort(context.session);
                if (!port) return deny();
                let release = () => {};
                const retire = () => { try { dispose(); } finally { queueMicrotask(() => release()); } };
                const registration = serverSessions.registerNativeSessionPrivateResource(port, retire);
                if (!registration) { serverSessions.releaseNativeSessionResourcePort(port); return deny(); }
                let releaseContext: () => void;
                try { releaseContext = lifecycle.retain(retire); }
                catch (error) {
                    serverSessions.unregisterNativeSessionPrivateResource(port, registration);
                    serverSessions.releaseNativeSessionResourcePort(port);
                    throw error;
                }
                let released = false;
                release = () => {
                    if (released) return;
                    released = true;
                    releaseContext();
                    serverSessions.unregisterNativeSessionPrivateResource(port, registration);
                    serverSessions.releaseNativeSessionResourcePort(port);
                };
                return release;
            },
        };
        database.transaction(tx => result.assertCurrent(tx), { behavior: 'immediate' });
        return result;
    };
}

export function createNativePatientDocumentService(database: typeof dbServer, clock: () => number = Date.now) {
    return createPatientDocumentIntake(database, nativeHost(database), clock);
}
