import 'server-only';
import { randomBytes } from 'node:crypto';
import { types } from 'node:util';
import { z } from 'zod';
import type { PreparedContent, PreparedContentRead, PreparationRunnerConfiguration } from '../ai-preparation/preparation-core';
import { evaluateRedactionRuntimeEvidence, evidenceHash } from '../ai-redaction-evidence';

type CardRead = Readonly<Pick<PreparedContentRead, 'payloadSha256' | 'payloadBytes' | 'payload' | 'redactionIdentity'>>;
type CardJob = Readonly<{ ready: Promise<PreparedContent>; close(): Promise<void> }>;
export type CardBrokerInstallation = Readonly<{ runner: PreparationRunnerConfiguration;
    evidence: Readonly<{ validationJson: string; rolloutJson: string }> }>;
export type CardAttempt<Selection, Expected, Extra> = { token: object; id: string; generation: number; patient: string;
    selection: Selection; controller: AbortController; job: CardJob; core?: PreparedContent; expected: Expected; extra: Extra;
    payloadSha256?: string; payload?: string; consumed: boolean };
export type CardPreparation<Selection, Expected, Extra> = Readonly<{ selection: Selection; expected: Expected; extra: Extra; job: CardJob }>;
type CardBrokerProfile<Selection, Expected, Extra, Read extends CardRead> = Readonly<{
    deniedMessage: string;
    corpusJson: string;
    acceptsArrays: boolean;
    acceptPatient(selected: string): void;
    readPrepared(core: PreparedContent): Read;
    assertBoundary(read: Read, attempt: CardAttempt<Selection, Expected, Extra>): void;
    rethrows(error: unknown): boolean;
}>;

const configurationSchema = z.strictObject({ runner: z.strictObject({ pythonExecutable: z.string().min(1).max(4096),
    workerPath: z.string().min(1).max(4096), modelDirectory: z.string().min(1).max(4096) }),
    evidence: z.strictObject({ validationJson: z.string().min(1).max(2_097_152), rolloutJson: z.string().min(1).max(2_097_152) }) });
const opaque = (): object => Object.freeze(Object.create(null));
const SESSION_MS = 10 * 60_000, CONSENT_MS = 2 * 60_000;

export const randomCardRef = (prefix: string) => prefix + randomBytes(16).toString('hex');

export function createCardBrokerSession<Selection, Expected, Extra, Read extends CardRead>(
    input: CardBrokerInstallation, profile: CardBrokerProfile<Selection, Expected, Extra, Read>) {
    type Attempt = CardAttempt<Selection, Expected, Extra>;
    const fail = (cause?: unknown): never => {
        throw cause === undefined ? new Error(profile.deniedMessage) : new Error(profile.deniedMessage, { cause });
    };
    const plainData = (value: unknown, depth = 0): void => {
        if (depth > 8) return fail();
        if (!value || typeof value !== 'object') return;
        const allowedPrototype = profile.acceptsArrays && Array.isArray(value) ? Array.prototype : Object.prototype;
        if (types.isProxy(value) || Object.getPrototypeOf(value) !== allowedPrototype) return fail();
        for (const key of Reflect.ownKeys(value)) {
            const d = Object.getOwnPropertyDescriptor(value, key);
            if (Array.isArray(value) && key === 'length') continue;
            if (typeof key !== 'string' || !d?.enumerable || !('value' in d)) return fail();
            plainData(d.value, depth + 1);
        }
    };
    let installation: z.infer<typeof configurationSchema>;
    try { plainData(input); installation = configurationSchema.parse(input); } catch (error) { return fail(error); }
    let validation: unknown, rollout: unknown;
    try { validation = JSON.parse(installation.evidence.validationJson); rollout = JSON.parse(installation.evidence.rolloutJson); } catch (error) { return fail(error); }
    const corpus = JSON.parse(profile.corpusJson);
    const validationSha256 = evidenceHash(installation.evidence.validationJson), corpusSha256 = evidenceHash(profile.corpusJson);
    const session = randomCardRef('session_'), started = Date.now(), expires = started + SESSION_MS;
    let pseudonym = randomCardRef('card_');
    let lastTime = started, generation = 0, patient: string | undefined, revoked = false, active: Attempt | undefined;
    let cleanup = Promise.resolve();
    const prepared = new WeakMap<object, Attempt>();
    const consents = new WeakMap<object, { attempt: Attempt; digest: string; expires: number }>();
    function now(): number {
        const time = Date.now();
        if (revoked || !Number.isFinite(time) || time < lastTime || time >= expires) {
            revoked = true; patient = undefined;
            clearTimeout(timer);
            void retire().catch(() => {});
            return fail();
        }
        lastTime = time;
        return time;
    }
    function handle(value: unknown): object {
        if (!value || typeof value !== 'object' || types.isProxy(value)) return fail();
        return value;
    }
    function attemptFor(token: object): Attempt {
        return prepared.get(handle(token)) ?? fail();
    }
    function current(attempt: Attempt, evidenceExpiresAt = expires): number {
        const time = now();
        if (time >= evidenceExpiresAt || active !== attempt || attempt.consumed || attempt.generation !== generation
            || attempt.patient !== patient || attempt.controller.signal.aborted) return fail();
        return time;
    }
    function boundary(attempt: Attempt): { read: Read; evidenceExpiresAt: number } {
        current(attempt);
        if (!attempt.core) return fail();
        const read = profile.readPrepared(attempt.core);
        profile.assertBoundary(read, attempt);
        if (evidenceHash(read.payload) !== read.payloadSha256 || Buffer.byteLength(read.payload, 'utf8') !== read.payloadBytes) return fail();
        const evaluated = evaluateRedactionRuntimeEvidence({ validation, validationSha256, corpus, corpusSha256, rollout,
            observed: read.redactionIdentity, now: now() });
        if (evaluated.status !== 'valid' || evaluated.expiresAt === null) return fail();
        return { read, evidenceExpiresAt: evaluated.expiresAt };
    }
    function retire(): Promise<void> {
        const previous = active;
        active = undefined;
        if (!previous) return cleanup;
        prepared.delete(previous.token);
        previous.controller.abort();
        cleanup = Promise.all([cleanup, previous.job.close()]).then(() => {});
        void cleanup.catch(() => {});
        return cleanup;
    }
    const controls = Object.freeze({
        selectPatient(selected: string): Promise<void> {
            now();
            if (typeof selected !== 'string') return fail();
            profile.acceptPatient(selected);
            generation++; patient = selected; pseudonym = randomCardRef('card_');
            return retire();
        },
        async prepare<Parsed>(parse: () => Parsed,
            start: (parsed: Parsed, context: Readonly<{ patient: string; pseudonym: string; runner: PreparationRunnerConfiguration;
                signal: AbortSignal }>) => CardPreparation<Selection, Expected, Extra>): Promise<object> {
            try {
                now();
                if (!patient) return fail();
                const parsed = parse();
                const previousCleanup = retire();
                const token = opaque(), controller = new AbortController();
                const { selection, expected, extra, job } = start(parsed,
                    { patient, pseudonym, runner: installation.runner, signal: controller.signal });
                const attempt: Attempt = { token, id: randomCardRef('attempt_'), generation, patient, selection, expected, extra, job, controller, consumed: false };
                active = attempt;
                try {
                    await previousCleanup;
                    attempt.core = await job.ready;
                    const { read, evidenceExpiresAt } = boundary(attempt);
                    attempt.payloadSha256 = read.payloadSha256; attempt.payload = read.payload;
                    current(attempt, evidenceExpiresAt);
                    prepared.set(token, attempt);
                    return token;
                } catch (error) {
                    if (active === attempt) await retire(); else await job.close();
                    if (profile.rethrows(error)) throw error;
                    return fail(error);
                }
            } catch (error) { if (profile.rethrows(error)) throw error; return fail(error); }
        },
        review(token: object) {
            try {
                const attempt = attemptFor(token);
                const { read, evidenceExpiresAt } = boundary(attempt);
                if (read.payload !== attempt.payload || read.payloadSha256 !== attempt.payloadSha256) return fail();
                const review = Object.freeze({ patient: attempt.patient, selection: attempt.selection, session, attempt: attempt.id,
                    payload: read.payload, payloadSha256: read.payloadSha256, payloadBytes: read.payloadBytes });
                current(attempt, evidenceExpiresAt);
                return review;
            } catch (error) { return fail(error); }
        },
        approve(token: object, reviewedPayloadSha256: string): object {
            try {
                const attempt = attemptFor(token);
                const { read, evidenceExpiresAt } = boundary(attempt);
                if (typeof reviewedPayloadSha256 !== 'string' || read.payload !== attempt.payload
                    || read.payloadSha256 !== attempt.payloadSha256 || reviewedPayloadSha256 !== read.payloadSha256) return fail();
                const consent = opaque();
                const time = current(attempt, evidenceExpiresAt);
                consents.set(consent, { attempt, digest: read.payloadSha256, expires: Math.min(time + CONSENT_MS, expires) });
                return consent;
            } catch (error) { return fail(error); }
        },
        withBoundary<Result>(token: object, project: (read: Read) => Result): Result {
            const attempt = attemptFor(token);
            const { read, evidenceExpiresAt } = boundary(attempt);
            const result = project(read);
            current(attempt, evidenceExpiresAt);
            return result;
        },
        resolveSource<Source extends object>(token: object, lookup: (attempt: Attempt) => Source): Readonly<Source> {
            const attempt = attemptFor(token);
            current(attempt);
            const source = Object.freeze(lookup(attempt));
            current(attempt);
            return source;
        },
        revoke(): Promise<void> { revoked = true; generation++; patient = undefined; clearTimeout(timer); return retire(); },
        fail,
        plainData,
    });
    const reader = Object.freeze({
        takeApprovedBytes(token: object, consentToken: object): string {
            try {
                const attempt = attemptFor(token), consent = consents.get(handle(consentToken)) ?? fail();
                if (consent.attempt !== attempt || now() >= consent.expires) return fail();
                const { read, evidenceExpiresAt } = boundary(attempt);
                if (read.payloadSha256 !== consent.digest || read.payload !== attempt.payload || read.payloadSha256 !== attempt.payloadSha256) return fail();
                const time = current(attempt, evidenceExpiresAt);
                if (time >= consent.expires || consents.get(consentToken) !== consent || consent.attempt !== attempt
                    || prepared.get(token) !== attempt) return fail();
                attempt.consumed = true; consents.delete(consentToken);
                return read.payload;
            } catch (error) { return fail(error); }
        },
    });
    const timer = setTimeout(() => { void controls.revoke().catch(() => {}); }, SESSION_MS);
    timer.unref();
    return Object.freeze({ controls, reader });
}
