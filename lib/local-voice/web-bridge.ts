import { createHash } from 'node:crypto';
import type { VoiceVisit } from './visit';
import { prepareVoiceModelText } from './model-text';
import { LocalVoiceError, localVoiceClient, localVoiceEndpointFromEnv, type LocalVoiceEndpoint, type LocalVoiceSnapshot } from './client.mjs';

export type LocalVoiceMode = 'visit' | 'dictation';
export type LocalVoiceAvailability = 'ready' | 'model-missing' | 'model-incomplete' | 'off' | 'unsupported';
export type LocalVoiceForeign =
    | { kind: 'patient'; subject: string; patientId: string }
    | { kind: 'first-visit'; subject: string }
    | { kind: 'other-user' };
export type LocalVoicePageSnapshot = Pick<LocalVoiceSnapshot, 'id' | 'subject' | 'mode' | 'state' | 'fault' | 'visible' | 'elapsedMs' | 'limitReached' | 'allowed' | 'live' | 'review'>
    & { nextSequence: number; acceptedSamples: number };
export type LocalVoiceReply = { status: number; body: unknown };

type Client = ReturnType<typeof localVoiceClient>;
type Owner = { deleting: boolean; caller: VoiceVisit; lease: NodeJS.Timeout; blocks: Set<Uint8Array>; subject: string; next: number; lastBlock?: string; queue: Promise<unknown>; retire: Set<() => void> };

const SUBJECT = /^(paziente|prima-visita):[A-Za-z0-9-]{8,64}$/u;
const SESSION = /^[a-f0-9]{32}$/u;
const MAX_VOCABULARY = 200;
const MAX_TERM = 80;

export function localVoiceSubject(value: unknown): string | null {
    return typeof value === 'string' && SUBJECT.test(value) ? value : null;
}

function foreignOf(owner: Owner | undefined, caller: VoiceVisit, subject: string): LocalVoiceForeign {
    if (!owner || owner.caller.session !== caller.session) return { kind: 'other-user' };
    const patient = /^paziente:(.+)$/u.exec(subject);
    return patient ? { kind: 'patient', subject, patientId: patient[1] } : { kind: 'first-visit', subject };
}

function pageSnapshot(snapshot: LocalVoiceSnapshot, nextSequence: number): LocalVoicePageSnapshot {
    const { id, subject, mode, state, fault, visible, elapsedMs, limitReached, allowed, live, review } = snapshot;
    return { id, subject, mode, state, fault, visible, elapsedMs, limitReached, allowed, live, review, nextSequence, acceptedSamples: snapshot.acceptedSamples };
}

function vocabularyOf(value: unknown): string[] {
    if (!Array.isArray(value)) return [];
    const terms = value.filter((term): term is string => typeof term === 'string')
        .map((term) => term.normalize('NFC').trim()).filter((term) => term.length > 0 && term.length <= MAX_TERM);
    return [...new Set(terms)].slice(0, MAX_VOCABULARY);
}

function orphanOf(error: unknown): string | null {
    if (!(error instanceof LocalVoiceError) || error.code !== 'session-active') return null;
    const id = (error.body as { session?: { id?: unknown } } | undefined)?.session?.id;
    return typeof id === 'string' && SESSION.test(id) ? id : null;
}

function failure(error: unknown): LocalVoiceReply {
    if (error instanceof LocalVoiceError) {
        if (error.code === 'unreachable' || error.code === 'identity') return { status: 503, body: { error: 'off' } };
        const status = typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 502;
        return { status, body: { error: error.code } };
    }
    return { status: 502, body: { error: 'failed' } };
}

/**
 * The only path from a page to the local voice service (ADR 0204): the page never talks to it.
 * A transcript reaches a page only for the user who started the session and for the subject it was started for.
 */
export function createLocalVoiceBridge({ endpoint = localVoiceEndpointFromEnv, platform = process.platform, client = localVoiceClient, leaseMs = 300_000 }: {
    leaseMs?: number; endpoint?: () => LocalVoiceEndpoint | null; platform?: NodeJS.Platform; client?: (endpoint: LocalVoiceEndpoint) => Client;
} = {}) {
    const owners = new Map<string, Owner>();
    let creationQueue: Promise<unknown> = Promise.resolve();
    const connect = () => {
        const target = endpoint();
        return target ? client(target) : null;
    };
    const owned = (id: unknown, caller: VoiceVisit, subject: unknown): Owner | null => {
        if (typeof id !== 'string' || !SESSION.test(id)) return null;
        const owner = owners.get(id);
        if (owner && !owner.deleting && owner.caller.session === caller.session && owner.caller.visit === caller.visit && owner.subject === localVoiceSubject(subject)) {
            owner.lease.refresh();
            return owner;
        }
        return null;
    };
    const revoke = (id: string, owner: Owner) => {
        if (owners.get(id) === owner) owners.delete(id);
        for (const block of owner.blocks) block.fill(0);
        owner.blocks.clear();
        const retire = [...owner.retire];
        owner.retire.clear();
        for (const callback of retire) callback();
    };
    const matching = (id: string, owner: Owner, snapshot: LocalVoiceSnapshot): LocalVoiceReply => owners.get(id) === owner
        && snapshot.id === id && snapshot.subject === owner.subject
        ? { status: 200, body: pageSnapshot(snapshot, owner.next) }
        : { status: 409, body: { error: 'subject-mismatch' } };

    return {
        async status(caller: VoiceVisit, subject: unknown): Promise<LocalVoiceReply> {
            const expected = localVoiceSubject(subject);
            if (!expected) return { status: 400, body: { error: 'subject' } };
            const voice = connect();
            if (!voice) return { status: 200, body: { availability: platform === 'darwin' ? 'off' : 'unsupported', session: null } };
            let status: { model?: string; session?: { id: string; subject: string; state: string } | null };
            try { status = await voice.status(); } catch { return { status: 200, body: { availability: 'off', session: null } }; }
            const availability: LocalVoiceAvailability = status.model === 'ready' ? 'ready' : status.model === 'incomplete' ? 'model-incomplete' : 'model-missing';
            const current = status.session;
            const owner = current ? owners.get(current.id) : undefined;
            if (!current || !owner) return { status: 200, body: { availability, session: null } };
            const own = owner.caller.session === caller.session && owner.caller.visit === caller.visit && owner.subject === expected && current.subject === expected;
            return { status: 200, body: { availability, session: own
                ? { id: current.id, state: current.state, own: true }
                : { id: owner.caller.session === caller.session && owner.subject.startsWith('prima-visita:') ? current.id : null, state: current.state, own: false, foreign: foreignOf(owner, caller, owner.subject) } } };
        },

        async create(caller: VoiceVisit, input: { subject?: unknown; mode?: unknown; vocabulary?: unknown }): Promise<LocalVoiceReply> {
            const subject = localVoiceSubject(input.subject);
            const mode: LocalVoiceMode | null = input.mode === 'visit' || input.mode === 'dictation' ? input.mode : null;
            if (!subject || !mode) return { status: 400, body: { error: 'request' } };
            const request = { mode, subject, vocabulary: vocabularyOf(input.vocabulary) } as const;
            const registered = creationQueue.then(async () => {
                const voice = connect();
                if (!voice) throw new LocalVoiceError('off', 503);
                const created = await voice.create(request).catch(async (error: unknown) => {
                    const orphan = orphanOf(error);
                    if (!orphan || owners.has(orphan)) throw error;
                    await voice.discard(orphan);
                    return voice.create(request);
                });
                if (created.subject !== subject) {
                    await voice.discard(created.id).catch(() => undefined);
                    throw new LocalVoiceError('subject-mismatch', 409);
                }
                const lease = setTimeout(() => {
                    const current = owners.get(created.id);
                    if (!current || current.lease !== lease) return;
                    revoke(created.id, current);
                    void voice.discard(created.id).catch(() => undefined);
                }, leaseMs);
                lease.unref();
                const owner: Owner = { deleting: false, caller, lease, subject, blocks: new Set(), next: 0, queue: Promise.resolve(), retire: new Set() };
                owners.set(created.id, owner);
                return { voice, id: created.id, owner };
            });
            creationQueue = registered.catch(() => undefined);
            try {
                const { voice, id, owner } = await registered;
                try {
                    const reply = matching(id, owner, await voice.command(id, 'start'));
                    if (reply.status === 200) return reply;
                    throw new LocalVoiceError('subject-mismatch', 409);
                } catch (error) {
                    revoke(id, owner);
                    clearTimeout(owner.lease);
                    await voice.discard(id).catch(() => undefined);
                    throw error;
                }
            } catch (error) { return failure(error); }
        },

        async snapshot(caller: VoiceVisit, id: unknown, subject: unknown): Promise<LocalVoiceReply> {
            const owner = owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            try { return matching(id as string, owner, await voice.get(id as string)); } catch (error) { return failure(error); }
        },

        async command(caller: VoiceVisit, id: unknown, subject: unknown, command: unknown): Promise<LocalVoiceReply> {
            const owner = owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            if (command !== 'pause' && command !== 'resume' && command !== 'stop') return { status: 400, body: { error: 'request' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            const run = owner.queue.then(() => {
                if (owners.get(id as string) !== owner) throw new LocalVoiceError('session-not-found', 404);
                return voice.command(id as string, command);
            });
            owner.queue = run.catch(() => undefined);
            try { return matching(id as string, owner, await run); } catch (error) { return failure(error); }
        },

        /** Blocks reach the service once each and in the page's order; a repeated block is acknowledged, not resent. */
        async audio(caller: VoiceVisit, id: unknown, subject: unknown, sequence: unknown, pcm: Uint8Array): Promise<LocalVoiceReply> {
            const owner = owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            const seq = typeof sequence === 'string' && /^(0|[1-9][0-9]{0,8})$/u.test(sequence) ? Number(sequence) : null;
            if (seq === null || pcm.byteLength === 0 || pcm.byteLength % 2 !== 0) return { status: 400, body: { error: 'request' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            owner.blocks.add(pcm);
            const run = owner.queue.then(async (): Promise<LocalVoiceReply> => {
                if (owners.get(id as string) !== owner) return { status: 404, body: { error: 'session-not-found' } };
                if (seq > owner.next) return { status: 409, body: { error: 'out-of-order', expected: owner.next } };
                const digest = createHash('sha256').update(pcm).digest('base64');
                if (seq < owner.next) return { status: 202, body: { sequence: seq, repeated: true, expected: owner.next,
                    confirmed: seq === owner.next - 1 && owner.lastBlock === digest ? true : undefined } };
                await voice.audio(id as string, pcm);
                owner.lastBlock = digest;
                owner.next += 1;
                return { status: 202, body: { sequence: seq } };
            });
            owner.queue = run.catch(() => undefined);
            try { return await run; } catch (error) { return failure(error); }
            finally { owner.blocks.delete(pcm); pcm.fill(0); }
        },

        async prepareModel(caller: VoiceVisit, id: string, subject: unknown, consent: unknown, reviewedSha256: unknown): Promise<LocalVoiceReply> {
            const owner = owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            if (consent !== id) return { status: 403, body: { error: 'visit-consent-required' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            try {
                const snapshot = await voice.get(id);
                const reply = matching(id, owner, snapshot);
                if (reply.status !== 200) return reply;
                if (!snapshot.review?.text.trim()) return { status: 409, body: { error: 'review-required' } };
                return prepareVoiceModelText(snapshot.review.text, reviewedSha256);
            } catch (error) { return failure(error); }
        },

        async reviewed(caller: VoiceVisit, id: string, subject: unknown, retire: () => void): Promise<LocalVoiceReply> {
            const owner = owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            try {
                const snapshot = await voice.get(id);
                const reply = matching(id, owner, snapshot);
                if (reply.status !== 200) return reply;
                if (snapshot.state !== 'review' || !snapshot.review || owners.get(id) !== owner) return { status: 409, body: { error: 'review-required' } };
                owner.retire.add(retire);
                return { status: 200, body: null };
            } catch (error) { return failure(error); }
        },

        async discard(caller: VoiceVisit, id: string, subject: unknown, foreignFirstVisit = false): Promise<LocalVoiceReply> {
            const candidate = owners.get(id);
            const owner = foreignFirstVisit && candidate && !candidate.deleting && candidate.caller.session === caller.session && candidate.subject === subject
                && candidate.subject.startsWith('prima-visita:') ? candidate : owned(id, caller, subject);
            if (!owner) return { status: 404, body: { error: 'session-not-found' } };
            const voice = connect();
            if (!voice) return { status: 503, body: { error: 'off' } };
            const deleting = { ...owner, deleting: true };
            revoke(id, owner);
            owners.set(id, deleting);
            try {
                const discarded = await voice.discard(id);
                revoke(id, deleting);
                clearTimeout(owner.lease);
                return discarded ? { status: 204, body: null } : { status: 404, body: { error: 'session-not-found' } };
            } catch (error) {
                await owner.queue;
                if (owners.get(id) === deleting) owners.set(id, { ...owner });
                return failure(error);
            }
        },
    };
}

export type LocalVoiceBridge = ReturnType<typeof createLocalVoiceBridge>;

const shared = globalThis as typeof globalThis & { mediflowLocalVoiceBridge?: LocalVoiceBridge };

export function localVoiceBridge(): LocalVoiceBridge {
    shared.mediflowLocalVoiceBridge ??= createLocalVoiceBridge();
    return shared.mediflowLocalVoiceBridge;
}
