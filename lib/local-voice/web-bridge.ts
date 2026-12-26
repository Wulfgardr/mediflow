import { createHash } from 'node:crypto';
import type { VoiceVisit } from './visit';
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
export type VoiceRegistration = (dispose: () => void) => (() => void) | null;

type Client = ReturnType<typeof localVoiceClient>;
type Owner = { deleting: boolean; caller: VoiceVisit; lease: NodeJS.Timeout; release: () => void; blocks: Set<Uint8Array>; subject: string; next: number; lastBlock?: string; queue: Promise<unknown>; retire?: () => void };

const SUBJECT = /^(paziente|prima-visita|dettato):[A-Za-z0-9-]{8,64}$/u;
const SESSION = /^[a-f0-9]{32}$/u;
const MAX_VOCABULARY = 200;
const MAX_TERM = 80;

export function localVoiceSubject(value: unknown): string | null {
    return typeof value === 'string' && SUBJECT.test(value) ? value : null;
}

function foreignOf({ caller, subject }: Owner, viewer: VoiceVisit): LocalVoiceForeign {
    if (caller.session !== viewer.session) return { kind: 'other-user' };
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
    if (!(error instanceof LocalVoiceError)) return { status: 502, body: { error: 'failed' } };
    if (error.code === 'unreachable' || error.code === 'identity') return { status: 503, body: { error: 'off' } };
    const status = typeof error.status === 'number' && error.status >= 400 && error.status < 600 ? error.status : 502;
    return { status, body: { error: error.code } };
}

/**
 * The only path from a page to the local voice service (ADR 0204): the page never talks to it.
 * A transcript reaches a page only for the user who started the session and for the subject it was started for.
 */
export function createLocalVoiceBridge({ endpoint = localVoiceEndpointFromEnv, platform = process.platform, client = localVoiceClient, leaseMs = 300_000 }: {
    leaseMs?: number; endpoint?: () => LocalVoiceEndpoint | null; platform?: NodeJS.Platform; client?: (endpoint: LocalVoiceEndpoint) => Client;
} = {}) {
    const owners = new Map<string, Owner>();
    let creationQueue = Promise.resolve();
    const done = () => undefined;
    const connect = () => {
        const target = endpoint();
        return target ? client(target) : null;
    };
    const missing: LocalVoiceReply = { status: 404, body: { error: 'session-not-found' } };
    const access = async (caller: VoiceVisit, id: unknown, subject: unknown,
        run: (voice: Client, id: string, owner: Owner) => Promise<LocalVoiceReply>, foreignFirstVisit = false): Promise<LocalVoiceReply> => {
        if (typeof id !== 'string' || !SESSION.test(id)) return missing;
        const owner = owners.get(id);
        if (!owner || owner.deleting || owner.caller.session !== caller.session || owner.subject !== localVoiceSubject(subject)) return missing;
        if (owner.caller.visit !== caller.visit && !(foreignFirstVisit && owner.subject.startsWith('prima-visita:'))) return missing;
        const voice = connect();
        if (!voice) return { status: 503, body: { error: 'off' } };
        owner.lease.refresh();
        try { return await run(voice, id, owner); } catch (error) { return failure(error); }
    };
    const revoke = (id: string, owner: Owner, deleting = false) => {
        if (owners.get(id) === owner) owners.delete(id);
        if (!deleting) {
            clearTimeout(owner.lease);
            owner.release();
        }
        for (const block of owner.blocks) block.fill(0);
        owner.blocks.clear();
        owner.retire?.();
        delete owner.retire;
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
            if (!current || !owner || owner.deleting) return { status: 200, body: { availability, session: null } };
            const own = owner.caller.session === caller.session && owner.caller.visit === caller.visit && owner.subject === expected && current.subject === expected;
            return { status: 200, body: { availability, session: own
                ? { id: current.id, state: current.state, own: true }
                : { id: owner.caller.session === caller.session && owner.subject.startsWith('prima-visita:') ? current.id : null, state: current.state, own: false, foreign: foreignOf(owner, caller) } } };
        },

        async create({ onRetire = () => done, ...caller }: VoiceVisit & { onRetire?: VoiceRegistration },
            input: { subject?: unknown; mode?: unknown; vocabulary?: unknown }): Promise<LocalVoiceReply> {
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
                const expire = () => {
                    const current = owners.get(created.id);
                    if (current?.lease !== lease) return;
                    revoke(created.id, current);
                    void voice.discard(created.id).catch(done);
                };
                const release = onRetire(expire);
                if (!release || created.subject !== subject) {
                    release?.();
                    await voice.discard(created.id).catch(done);
                    throw release ? new LocalVoiceError('subject-mismatch', 409) : new LocalVoiceError('unauthorized', 401);
                }
                const lease = setTimeout(expire, leaseMs).unref();
                const owner: Owner = { deleting: false, caller, lease, release, subject, blocks: new Set(), next: 0, queue: Promise.resolve() };
                owners.set(created.id, owner);
                return { voice, id: created.id, owner, expire };
            });
            creationQueue = registered.then(done, done);
            return registered.then(async ({ voice, id, owner, expire }) => {
                if (owners.get(id) !== owner) return missing;
                try {
                    const reply = matching(id, owner, await voice.command(id, 'start'));
                    if (reply.status !== 200) expire();
                    return reply;
                } catch (error) {
                    expire();
                    throw error;
                }
            }).catch(failure);
        },

        snapshot(caller: VoiceVisit, id: unknown, subject: unknown) {
            return access(caller, id, subject, async (voice, key, owner) => matching(key, owner, await voice.get(key)));
        },

        command(caller: VoiceVisit, id: unknown, subject: unknown, command: unknown) {
            return access(caller, id, subject, async (voice, key, owner) => {
                if (command !== 'pause' && command !== 'resume' && command !== 'stop') return { status: 400, body: { error: 'request' } };
                const run = owner.queue.then(() => {
                    if (owners.get(key) !== owner) throw new LocalVoiceError('session-not-found', 404);
                    return voice.command(key, command);
                });
                owner.queue = run.then(done, done);
                return matching(key, owner, await run);
            });
        },

        /** Blocks reach the service once each and in the page's order; a repeated block is acknowledged, not resent. */
        audio(caller: VoiceVisit, id: unknown, subject: unknown, sequence: unknown, pcm: Uint8Array) {
            return access(caller, id, subject, async (voice, key, owner) => {
                const seq = typeof sequence === 'string' && /^(0|[1-9][0-9]{0,8})$/u.test(sequence) ? Number(sequence) : null;
                if (seq === null || pcm.byteLength === 0 || pcm.byteLength % 2 !== 0) return { status: 400, body: { error: 'request' } };
                owner.blocks.add(pcm);
                const run = owner.queue.then(async (): Promise<LocalVoiceReply> => {
                    if (owners.get(key) !== owner) return missing;
                    if (seq > owner.next) return { status: 409, body: { error: 'out-of-order', expected: owner.next } };
                    const digest = createHash('sha256').update(pcm).digest('base64');
                    if (seq < owner.next) return { status: 202, body: { sequence: seq, repeated: true, expected: owner.next,
                        confirmed: seq === owner.next - 1 && owner.lastBlock === digest ? true : undefined } };
                    await voice.audio(key, pcm);
                    if (owners.get(key) !== owner) return missing;
                    owner.lastBlock = digest;
                    owner.next += 1;
                    return { status: 202, body: { sequence: seq } };
                });
                owner.queue = run.then(done, done);
                try { return await run; } finally { owner.blocks.delete(pcm); pcm.fill(0); }
            });
        },

        reviewed(caller: VoiceVisit, id: string, subject: unknown, retire: () => void) {
            return access(caller, id, subject, async (voice, key, owner) => {
                const snapshot = await voice.get(key);
                const reply = matching(key, owner, snapshot);
                if (reply.status !== 200) return reply;
                if (snapshot.state !== 'review' || !snapshot.review) return { status: 409, body: { error: 'review-required' } };
                owner.retire?.();
                owner.retire = retire;
                return { status: 200, body: null };
            });
        },

        discard(caller: VoiceVisit, id: string, subject: unknown, foreignFirstVisit = false) {
            return access(caller, id, subject, async (voice, key, owner) => {
                revoke(key, owner, true);
                const deleting = { ...owner, deleting: true };
                owners.set(key, deleting);
                try {
                    const discarded = await voice.discard(key);
                    revoke(key, deleting);
                    return discarded ? { status: 204, body: null } : missing;
                } catch (error) {
                    await owner.queue;
                    if (owners.get(key) === deleting) owners.set(key, { ...owner });
                    throw error;
                }
            }, foreignFirstVisit);
        },
    };
}

export type LocalVoiceBridge = ReturnType<typeof createLocalVoiceBridge>;

const shared = globalThis as typeof globalThis & { mediflowLocalVoiceBridge?: LocalVoiceBridge };

export function localVoiceBridge(): LocalVoiceBridge {
    shared.mediflowLocalVoiceBridge ??= createLocalVoiceBridge();
    return shared.mediflowLocalVoiceBridge;
}
