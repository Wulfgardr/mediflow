import 'server-only';
import { randomUUID } from 'node:crypto';
import { agentConfirmationFiscalCode, agentConfirmationPatientState, agentVisitOutcome, applyConfirmedAgentVisit, recordDeniedAgentVisitConfirmation } from './agent-visit-application';
import { agentCassetteReviewStatus, readAgentCassette } from './agent-cassette-store';
import { createAgentMandateStore } from './agent-mandate-store';
import { openDbServer } from './db-server';
import { agentCassetteConfirmsNatively, type AgentApplication } from './agent-visit-application-contract';
import { launchNativeVisitConfirmation, nativeVisitConfirmationConfigured } from './agent-visit-confirmation-native';
import { createVisitConfirmationChallenge } from './agent-visit-confirmation-proof';
import { visitConfirmationDurationMs, type AgentVisitOutcome, type VisitConfirmationReceipt, type VisitConfirmationTicket } from './agent-visit-confirmation-contract';
import { archiveGenerationForSession, currentArchiveGeneration } from './security/archive-session-generation';
import type { AgentPrincipal } from './agent-pairing-store';
import type { ServerSession } from './security/server-session';
import { mintResourcePort, registerPrivateResource, releaseResourcePort, unregisterPrivateResource } from './security/web-auth-lifecycle-owner-adapter';
import { isCurrentServerSession } from './security/current-session-authority';

type NativePeer = Awaited<ReturnType<typeof launchNativeVisitConfirmation>>;
type AgentIdentity = Pick<AgentPrincipal, 'agentRef' | 'actorRef' | 'archiveGeneration' | 'mandateRef'>;
type SessionPreparation = Readonly<{ sessionId: string; patientId: string; patientVersion: number; patientState: string; fiscalCode: string }>;
type Confirmation = VisitConfirmationTicket & {
    identity: AgentIdentity;
    modelProvider: AgentPrincipal['modelProvider'];
    state: { kind: 'waiting' } | { kind: 'starting'; prepared: SessionPreparation; abort: AbortController }
        | { kind: 'ready' | 'showing'; prepared: SessionPreparation; abort: AbortController; peer: NativePeer }
        | { kind: 'closed' };
    cleanup?: () => void;
    deadline: number;
    wake: ReturnType<typeof setTimeout>;
};
const globalState = globalThis as typeof globalThis & { mediFlowVisitConfirmations?: Map<string, Confirmation> };
const requests = globalState.mediFlowVisitConfirmations ??= new Map();
const denied = () => new Error('VISIT_CONFIRMATION_DENIED');
type VisitOutcomeReceipt = VisitConfirmationReceipt & { outcome: AgentVisitOutcome };

function installedClientStatus(outcome: AgentVisitOutcome): VisitConfirmationReceipt['status'] {
    if (outcome.stato === 'in_attesa') return 'waiting';
    if (outcome.stato === 'scartata') return 'not_applied';
    return 'corrette' in outcome && !(outcome.corrette + outcome.scartate + outcome.restano) ? 'applied' : 'unavailable';
}

function sameAgent(first: AgentIdentity, second: AgentIdentity): boolean {
    return first.actorRef === second.actorRef && first.agentRef === second.agentRef && first.mandateRef === second.mandateRef
        && first.archiveGeneration === second.archiveGeneration;
}

function retire(request: Confirmation, outcome: 'applied' | 'denied' = 'denied', reason = 'confirmation_not_applied') {
    if (request.state.kind === 'closed') return;
    const auditedDenial = outcome === 'denied' && request.state.kind === 'showing';
    if (outcome === 'applied' && 'peer' in request.state) {
        request.state.peer.complete();
    } else {
        if ('abort' in request.state) request.state.abort.abort();
        if ('peer' in request.state) request.state.peer.stop();
    }
    request.cleanup?.();
    clearTimeout(request.wake);
    request.state = { kind: 'closed' };
    requests.delete(request.reference);
    if (auditedDenial) {
        try { recordDeniedAgentVisitConfirmation({ ...request.identity, reference: request.reference, visitId: request.visitId,
            revision: request.revision, modelProvider: request.modelProvider }, reason); } catch {}
    }
}

function waiting(request: Confirmation): boolean {
    if (request.state.kind === 'closed') return false;
    if (performance.now() < request.deadline) return true;
    retire(request, 'denied', 'confirmation_expired');
    return false;
}

function fromCassette(request: Confirmation): boolean {
    const database = openDbServer(), row = readAgentCassette(database, request.visitId, request.identity.actorRef);
    if (!row || !sameAgent(row, request.identity) || row.revision !== request.revision || !agentCassetteConfirmsNatively(row)) return false;
    const mandate = createAgentMandateStore(database).read(row.mandateRef), { agentDisconnected, reviewBlock } = agentCassetteReviewStatus(database, row);
    return mandate?.revokedAt === null && mandate.expiresAt > Date.now() && !agentDisconnected && !reviewBlock
        && agentVisitOutcome(request.identity, request.visitId).stato === 'in_attesa';
}

function occupied(request: Confirmation): boolean {
    try {
        if (waiting(request) && fromCassette(request)) return true;
        retire(request, 'denied', 'visit_not_confirmable');
    } catch (error) {
        if (!/^SyntaxError|AGENT_CASSETTE_INVALID/u.test(String(error))) throw error;
        retire(request, 'denied', 'cassette_unreadable');
    }
    return false;
}

export function readVisitConfirmationReceipt(principal: AgentPrincipal, reference: string): VisitOutcomeReceipt {
    const outcome = agentVisitOutcome(principal, reference);
    requests.forEach(request => occupied(request));
    return { reference, status: installedClientStatus(outcome), outcome };
}

export function startVisitConfirmation(principal: AgentPrincipal, visitId: string): VisitOutcomeReceipt {
    const current = readVisitConfirmationReceipt(principal, visitId);
    return current.status === 'waiting' && !openVisitConfirmation(principal, visitId) ? { ...current, status: 'unavailable' } : current;
}

function openVisitConfirmation(principal: AgentPrincipal, visitId: string): boolean {
    const row = readAgentCassette(openDbServer(), visitId, principal.actorRef);
    if (!nativeVisitConfirmationConfigured() || !row || currentArchiveGeneration() !== principal.archiveGeneration) return false;
    const [existing] = requests.values();
    if (existing) return existing.visitId === visitId && sameAgent(existing.identity, principal);
    const identity = Object.freeze({ actorRef: principal.actorRef, archiveGeneration: principal.archiveGeneration,
        agentRef: principal.agentRef, mandateRef: principal.mandateRef });
    const pending: Confirmation = { reference: randomUUID(), visitId, revision: row.revision, identity, modelProvider: principal.modelProvider,
        state: { kind: 'waiting' }, deadline: performance.now() + visitConfirmationDurationMs,
        wake: setTimeout(() => retire(pending, 'denied', 'confirmation_expired'), visitConfirmationDurationMs) };
    pending.wake.unref();
    requests.set(pending.reference, pending);
    return occupied(pending);
}

function matchesSession(pending: Confirmation, session: ServerSession): boolean {
    return pending.identity.actorRef === session.userId && session.authChannel === 'web' && session.role === 'admin'
        && pending.identity.archiveGeneration === archiveGenerationForSession(session)
        && pending.identity.archiveGeneration === currentArchiveGeneration();
}

export function nextVisitConfirmation(session: ServerSession): VisitConfirmationTicket | null {
    const pending = [...requests.values()].find(request => occupied(request) && request.state.kind === 'waiting' && matchesSession(request, session));
    return pending ? { reference: pending.reference, visitId: pending.visitId, revision: pending.revision } : null;
}

export async function prepareVisitConfirmation(session: ServerSession, reference: string, patientId: string, patientVersion: number, signal: AbortSignal) {
    const pending = requests.get(reference);
    if (!pending || !occupied(pending) || pending.state.kind !== 'waiting' || !matchesSession(pending, session)) throw denied();
    const patientState = agentConfirmationPatientState(patientId, patientVersion);
    const prepared = Object.freeze({ sessionId: session.id, patientId, patientVersion, patientState, fiscalCode: agentConfirmationFiscalCode(patientId) });
    const port = mintResourcePort(session);
    if (!port) throw denied();
    const registration = registerPrivateResource(port, () => retire(pending, 'denied', 'session_retired'));
    if (!registration) {
        releaseResourcePort(port);
        throw denied();
    }
    pending.cleanup = () => {
        unregisterPrivateResource(port, registration);
        releaseResourcePort(port);
    };
    const abort = new AbortController();
    pending.state = { kind: 'starting', prepared, abort };
    try {
        const peer = await launchNativeVisitConfirmation(AbortSignal.any([abort.signal, signal]));
        if (!waiting(pending) || pending.state.kind !== 'starting' || signal.aborted) {
            peer.stop();
            throw denied();
        }
        pending.state = { kind: 'ready', prepared, abort, peer };
        return { agreementPublicKey: peer.registration.agreementPublicKey };
    } catch (error) {
        retire(pending);
        throw error;
    }
}

export function dismissVisitConfirmation(session: ServerSession, reference: string) {
    const pending = requests.get(reference);
    if (!pending || !waiting(pending) || !matchesSession(pending, session) || !('prepared' in pending.state)
        || pending.state.prepared.sessionId !== session.id) throw denied();
    retire(pending);
}

export async function presentVisitConfirmation(request: Request, session: ServerSession, currentSession: () => Promise<ServerSession | null>,
    reference: string, plan: AgentApplication, presentation: string) {
    const pending = requests.get(reference);
    if (!pending || !waiting(pending) || pending.state.kind !== 'ready' || !matchesSession(pending, session)) throw denied();
    const { prepared, peer, abort } = pending.state;
    if (prepared.sessionId !== session.id || plan.visitId !== pending.visitId || plan.cassetteRevision !== pending.revision
        || plan.patientId !== prepared.patientId || plan.expectedVersion !== prepared.patientVersion || plan.phase !== 'review') throw denied();

    pending.state = { kind: 'showing', prepared, peer, abort };
    const assertLive = () => {
        if (!waiting(pending) || pending.state.kind !== 'showing' || request.signal.aborted || abort.signal.aborted) throw denied();
        peer.assertLive();
    };
    const withdraw = () => retire(pending, 'denied', 'web_connection_closed');
    request.signal.addEventListener('abort', withdraw, { once: true });
    try {
        assertLive();
        if (!fromCassette(pending) || agentConfirmationPatientState(plan.patientId, plan.expectedVersion) !== prepared.patientState) throw denied();
        const expiresAt = Date.now() + Math.floor(pending.deadline - performance.now());
        const challenge = createVisitConfirmationChallenge({ ...pending.identity, ...prepared, reference, expiresAt,
            visitId: pending.visitId, revision: pending.revision }, plan, presentation, peer.registration.signingPublicKey);
        const proof = await peer.confirm(challenge.bytes, presentation);
        const current = await currentSession();
        if (!current || current.id !== session.id || !matchesSession(pending, current) || !isCurrentServerSession(current)) throw denied();
        const result = applyConfirmedAgentVisit(request, current, plan, { challenge, proof, assertLive });
        retire(pending, 'applied');
        return result;
    } catch (error) {
        retire(pending);
        throw error;
    } finally {
        request.signal.removeEventListener('abort', withdraw);
    }
}
