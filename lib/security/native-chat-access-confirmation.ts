import 'server-only';

import { serverSessions } from './web-auth-lifecycle-owner-adapter';
import { sessionMatchesArchive } from './archive-session-generation';
import { verifyHostCredentials } from './host-credential-verification';
import type { PairedNativeSession } from './paired-native-session';

export async function confirmNativeChatAccessPin(session: PairedNativeSession, pin: string): Promise<'confirmed' | 'denied' | 'locked'> {
    const port = serverSessions.mintNativeSessionResourcePort(session);
    if (!port) return 'denied';
    const use = serverSessions.beginNativeSessionResourceUse(port);
    try {
        if (!use || !sessionMatchesArchive(session)) return 'denied';
        const result = await verifyHostCredentials({ username: session.username, pin });
        if (result.kind === 'denied') return result.failureClass === 'locked' ? 'locked' : 'denied';
        if (result.account.id !== session.userId || result.account.username !== session.username
            || (result.account.role ?? 'user') !== session.role || !sessionMatchesArchive(session)
            || !serverSessions.commitNativeSessionResourceUse(use)) return 'denied';
        return 'confirmed';
    } catch { return 'denied'; }
    finally {
        if (use) serverSessions.abortNativeSessionResourceUse(use);
        serverSessions.releaseNativeSessionResourcePort(port);
    }
}
