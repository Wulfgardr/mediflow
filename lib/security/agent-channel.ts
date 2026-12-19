import 'server-only';
import { randomUUID } from 'node:crypto';
import type Database from 'better-sqlite3';
import { hasAttestedLoopbackIngress } from './loopback-ingress.mjs';
import { agentBearerHash, createAgentPairingStore, type AgentPrincipal } from '../agent-pairing-store';
import { registrationTokenHash, createAgentRegistrationStore } from '../agent-registration-store';
import { clinicalContentAllowed, type AgentOperation } from '../agent-mandate-contract';
import { desktopChannelFor } from '../../packages/aip/src/desktop-chat-channel';

export class AgentChannelDenied extends Error {
    constructor(readonly status: 401 | 403 | 404) { super('AGENT_CHANNEL_DENIED'); }
}
export function requireAgentLoopbackContext(request: Request): void {
    if (!hasAttestedLoopbackIngress(request)) throw new AgentChannelDenied(404);
}
const NON_BROWSER_FETCH_SITES = new Set(['none', 'same-origin']);

export function requireNonBrowserAgentRequest(request: Request, jsonBody: boolean): void {
    const site = request.headers.get('sec-fetch-site');
    if (request.headers.has('origin') || (site !== null && !NON_BROWSER_FETCH_SITES.has(site.trim().toLowerCase()))
        || (jsonBody && !/^application\/json(?:\s*;|$)/iu.test(request.headers.get('content-type') ?? ''))) throw new AgentChannelDenied(403);
}
function auditRevokedAgentAttempt(database: Database.Database, token: string, operation: AgentOperation): void {
    const time = Date.now();
    database.prepare(`INSERT INTO audit_events(event_id,schema_version,event_type,occurred_at,outcome,actor_type,actor_ref,
        subject_type,subject_ref,source_surface,proposer_ref,mandate_ref,model_provider,redacted_metadata,created_at)
        SELECT ?,1,'agent.operation.attempted',?,'denied','user',mandate.actor_ref,'agent_operation',?,'agent',
            revoked.agent_ref,mandate.id,mandate.provider,?,? FROM (
            SELECT id AS agent_ref,mandate_ref FROM agent_clients WHERE token_hash=? AND revoked_at IS NOT NULL
            UNION ALL
            SELECT grant.agent_ref,grant.mandate_ref FROM agent_unlock_grants AS grant
                JOIN agent_registrations AS registration ON registration.id=grant.agent_ref
                WHERE grant.token_hash=? AND registration.revoked_at IS NOT NULL
        ) AS revoked JOIN agent_mandates AS mandate ON mandate.id=revoked.mandate_ref`)
        .run(randomUUID(), time, operation, JSON.stringify({ flags: ['agent_revoked'] }), Math.floor(time / 1000),
            agentBearerHash(token), registrationTokenHash(token));
}

export function withAuthenticatedAgentTransaction<T>(database: Database.Database, request: Request, operation: AgentOperation | null,
    consume: (principal: AgentPrincipal) => T): T {
    requireAgentLoopbackContext(request);
    const match = /^Bearer (mfa_[A-Za-z0-9_-]{43})$/u.exec(request.headers.get('authorization') ?? '');
    if (!match) throw new AgentChannelDenied(401);
    const result = database.transaction(() => {
        const principal = createAgentPairingStore(database).principal(match[1]!)
            ?? createAgentRegistrationStore(database).principal(match[1]!);
        if (!principal) {
            if (operation) auditRevokedAgentAttempt(database, match[1]!, operation);
            return { admitted: false } as const;
        }
        const desktop = desktopChannelFor(principal.operations);
        if (operation && (desktop && operation.startsWith('visita.') || !principal.operations.includes(operation)
            || !clinicalContentAllowed(principal.modelProvider, principal.allowsClinicalEgress))) throw new AgentChannelDenied(403);
        return { admitted: true, value: consume(principal) } as const;
    }).immediate();
    if (!result.admitted) throw new AgentChannelDenied(401);
    return result.value;
}
export function agentChannelFailure(error: unknown): Response {
    const status = error instanceof AgentChannelDenied ? error.status : 503;
    return Response.json({ code: 'AGENT_CHANNEL_DENIED' }, { status, headers: { 'Cache-Control': 'no-store' } });
}
