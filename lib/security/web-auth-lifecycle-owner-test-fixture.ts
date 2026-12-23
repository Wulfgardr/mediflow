import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { bindSessionToArchive, currentArchiveGeneration } from './archive-session-generation';
import {
    begin,
    mintResourcePort,
    registerPrivateResource,
    bootstrapControl,
    issue,
    resolve,
    retire,
    retireForUser,
    type WebSessionProjection,
} from './web-auth-lifecycle-owner-adapter';
import { syntheticWebClientRequest } from './loopback-ingress-test-fixture';
import { presentedWebSessionProof, webSessionProofBindings } from './web-session-proof';
import type { ServerSession } from './server-session';

type SyntheticWebUser = Readonly<{ id: string; username: string; role: string }>;
export type SyntheticWebSessionContext = Readonly<{
    session: WebSessionProjection;
    controlId: string;
    etag: string;
}>;

/** Creates only synthetic, process-local Web projections for owner-bound tests. */
export function issueSyntheticWebSessionContext(user: SyntheticWebUser, suffix: string): SyntheticWebSessionContext {
    const control = bootstrapControl();
    if (!control) throw new Error('Synthetic Web control unavailable');
    const attempt = begin('login', {
        controlId: control.controlId,
        ifMatch: control.etag,
        idempotencyKey: `synthetic-owner-fixture-${suffix}`,
    });
    if (!attempt) throw new Error('Synthetic Web attempt unavailable');
    const issued = issue(attempt, user);
    if (!issued) throw new Error('Synthetic Web issue unavailable');
    const resolution = resolve(issued.sessionId, control.controlId);
    if (resolution.status !== 'active') throw new Error('Synthetic Web projection unavailable');
    const proof = presentedWebSessionProof(syntheticWebClientRequest('http://127.0.0.1').headers);
    const port = mintResourcePort(resolution.projection);
    if (!proof || !port) throw new Error('Synthetic Web proof unavailable');
    const revoke = webSessionProofBindings.bind(control.controlId, issued.sessionId, resolution.projection.expiresAt, proof);
    if (!registerPrivateResource(port, revoke)) {
        revoke();
        throw new Error('Synthetic Web proof registration unavailable');
    }
    if (process.env.MEDIFLOW_DATA_DIR && existsSync(join(process.env.MEDIFLOW_DATA_DIR, 'medical.db')))
        bindSessionToArchive(resolution.projection, currentArchiveGeneration());
    return Object.freeze({
        session: resolution.projection,
        controlId: control.controlId,
        etag: issued.etag,
    });
}

export function issueSyntheticWebSession(user: SyntheticWebUser, suffix: string): ServerSession {
    return issueSyntheticWebSessionContext(user, suffix).session;
}

export function retireSyntheticWebSession(session: ServerSession): void {
    retire(session, 'dispose');
}

export function retireSyntheticWebSessionsForUser(session: ServerSession): void {
    retireForUser(session);
}

/** Bind explicit synthetic auth-seam identities without changing the production admission rules. */
export function bindSyntheticArchiveSessions(...ids: string[]): string {
    const generation = currentArchiveGeneration();
    for (const id of ids) bindSessionToArchive({ id, expiresAt: Date.now() + 3_600_000 }, generation);
    return generation;
}

export function syntheticArchiveRequest(generation: string, input: RequestInfo | URL, init: RequestInit = {}): Request {
    const headers = new Headers(init.headers);
    headers.set('x-mediflow-archive-generation', generation);
    return new Request(input, { ...init, headers });
}
