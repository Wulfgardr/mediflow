import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { LOCAL_VOICE_MAX_REQUEST_BYTES } from './client.mjs';
import { localVoiceBridge, type LocalVoiceReply } from './web-bridge';

const BYTES_PER_MS = 32;
export const DICTATION_MAX_BYTES = 120_000 * BYTES_PER_MS;
const DISCARD_LIMIT_MS = 10_000;
const WAIT_LIMIT_MS = 170_000;
const WORK_LIMIT_MS = 2 * WAIT_LIMIT_MS;
const KEEP_MS = 600_000;
const MAX_ADMITTED = 2;
const POLL_MS = 100;
const RENEW_MS = 60_000;
const GAP_MS = 3_000;
const LETTERS_PER_SECOND = 12;
const SPARE_MS = 2_000;
const INVENTED_THANKS = /^grazie( a tutti)?\P{L}*$/iu;

export const DICTATION_FAILURES = {
    DICTATION_INVALID: [400, 'L’audio ricevuto non è valido.'],
    DICTATION_TOO_LONG: [413, 'Il dettato supera i due minuti.'],
    VOICE_RECORDING_OPEN: [409, 'Sul Mac c’è una registrazione aperta. Concludila, poi riprova.'],
    DICTATION_NO_WORDS: [422, 'Il Mac non ha riconosciuto parole.'],
    DICTATION_FAILED: [502, 'Trascrizione interrotta. L’audio è ancora sull’iPhone: riprova.'],
    DICTATION_PENDING: [503, 'Il Mac sta ancora trascrivendo. Riprova tra poco.'],
    VOICE_OFF: [503, 'Sul Mac la trascrizione non è attiva.'],
    VOICE_MODEL_MISSING: [503, 'Sul Mac manca il modello della voce. Installalo, poi riprova.'],
    DICTATION_QUEUE_FULL: [503, 'Il Mac sta già trascrivendo altri dettati. Riprova tra poco.'],
} as const;
type DictationFailure = keyof typeof DICTATION_FAILURES;

const FAILURE_OF: ReadonlyMap<string, DictationFailure> = new Map([
    ['session-active', 'VOICE_RECORDING_OPEN'],
    ['off', 'VOICE_OFF'],
    ['model-missing', 'VOICE_MODEL_MISSING'],
    ['model-invalid', 'VOICE_MODEL_MISSING'],
]);

export class DictationError extends Error {
    readonly code: DictationFailure;
    constructor(code: DictationFailure) {
        super(code);
        this.code = code;
    }
}

const lineSchema = z.object({ text: z.string().min(1), startMs: z.number(), endMs: z.number() });
const snapshotSchema = z.object({
    id: z.string(), state: z.string(), fault: z.string().nullable(), limitReached: z.boolean(), acceptedSamples: z.number(),
    review: z.object({ lines: z.array(lineSchema).min(1) }).nullable(),
});
const refusalSchema = z.object({ error: z.string() });
const statusSchema = z.object({ availability: z.enum(['ready', 'model-missing', 'model-incomplete', 'off', 'unsupported']) });

type Line = z.infer<typeof lineSchema>;
type Span = Pick<Line, 'startMs' | 'endMs'>;
export type Dictation = { durationMs: number; lines: Line[]; unrecognized: Span[] };

const failed = (reason: string) => new DictationError(FAILURE_OF.get(reason) ?? 'DICTATION_FAILED');

function snapshotOf(reply: LocalVoiceReply) {
    if (reply.status !== 200) throw failed(refusalSchema.parse(reply.body).error);
    const snapshot = snapshotSchema.parse(reply.body);
    if (snapshot.fault) throw failed(snapshot.fault);
    return snapshot;
}

function heard({ text, startMs, endMs }: Line): boolean {
    const spoken = text.replace(/\d/gu, 'sette');
    return !INVENTED_THANKS.test(text) && endMs - startMs < (spoken.length / LETTERS_PER_SECOND) * 1_000 + SPARE_MS;
}

function gapsOf(lines: readonly Span[], durationMs: number): Span[] {
    const gaps: Span[] = [];
    let heardMs = 0;
    for (const { startMs, endMs } of [...lines, { startMs: durationMs, endMs: durationMs }]) {
        if (startMs - heardMs >= GAP_MS) gaps.push({ startMs: heardMs, endMs: startMs });
        heardMs = Math.max(heardMs, endMs);
    }
    return gaps;
}

function reference() {
    const id = randomUUID();
    return { caller: { session: id, visit: id }, subject: `dettato:${id}` };
}

type InTime = <T>(work: Promise<T>) => Promise<T>;

async function transcribe(pcm: Uint8Array, inTime: InTime, discardMs: number, renewMs: number, close: (discarded: Promise<unknown>) => void): Promise<Dictation> {
    const bridge = localVoiceBridge();
    const { caller, subject } = reference();
    const opening = bridge.create(caller, { subject, mode: 'visit' }).then(snapshotOf);
    let renewal: NodeJS.Timeout | undefined;
    try {
        const { id } = await inTime(opening);
        renewal = setInterval(() => void bridge.snapshot(caller, id, subject), renewMs);
        const reach = async (...states: string[]) => {
            for (;;) {
                const snapshot = snapshotOf(await inTime(bridge.snapshot(caller, id, subject)));
                if (states.includes(snapshot.state)) return snapshot;
                await inTime(delay(POLL_MS));
            }
        };
        await reach('preparing', 'recording');
        for (let block = 0; block * LOCAL_VOICE_MAX_REQUEST_BYTES < pcm.byteLength; block += 1) {
            const start = block * LOCAL_VOICE_MAX_REQUEST_BYTES;
            await inTime(bridge.audio(caller, id, subject, String(block), pcm.subarray(start, start + LOCAL_VOICE_MAX_REQUEST_BYTES)));
        }
        snapshotOf(await inTime(bridge.command(caller, id, subject, 'stop')));
        const { acceptedSamples, limitReached, review } = await reach('review');
        if (limitReached || acceptedSamples * 2 !== pcm.byteLength) throw new DictationError('DICTATION_FAILED');
        if (!review) throw new DictationError('DICTATION_NO_WORDS');
        const durationMs = pcm.byteLength / BYTES_PER_MS;
        return { durationMs, lines: review.lines, unrecognized: gapsOf(review.lines.filter(heard), durationMs) };
    } finally {
        clearInterval(renewal);
        const discarded = opening.then(({ id }) => bridge.discard(caller, id, subject)).catch(() => undefined);
        close(discarded);
        await Promise.race([discarded, delay(discardMs, undefined, { ref: false })]);
    }
}

let turn: Promise<unknown> = Promise.resolve();
let admitted = 0;

export async function transcribeDictation(pcm: Uint8Array, limitMs = WORK_LIMIT_MS, discardMs = DISCARD_LIMIT_MS, renewMs = RENEW_MS): Promise<Dictation> {
    const { promise: expired, reject: expire } = Promise.withResolvers<never>();
    const timer = setTimeout(expire, limitMs, new DictationError('DICTATION_FAILED'));
    const inTime: InTime = (work) => Promise.race([expired, work]);
    try {
        if (admitted >= MAX_ADMITTED) throw new DictationError('DICTATION_QUEUE_FULL');
        admitted += 1;
        const previous = turn;
        const { promise: closed, resolve: close } = Promise.withResolvers<unknown>();
        turn = closed;
        try {
            await inTime(previous);
            return await transcribe(pcm, inTime, discardMs, renewMs, close);
        } finally {
            close(previous);
            admitted -= 1;
        }
    } finally {
        clearTimeout(timer);
        pcm.fill(0);
    }
}

type Job = { work: Promise<Dictation>; expiry: NodeJS.Timeout };
const jobs = new Map<string, Job>();

function forget(key: string): void {
    clearTimeout(jobs.get(key)?.expiry);
    jobs.delete(key);
}

function startJob(key: string, pcm: Uint8Array, keepMs: number): Job {
    const job = { work: transcribeDictation(pcm), expiry: setTimeout(forget, keepMs, key).unref() };
    jobs.set(key, job);
    job.work.catch(() => forget(key));
    return job;
}

export async function resumeDictation(phone: string, pcm: Uint8Array, waitMs = WAIT_LIMIT_MS, keepMs = KEEP_MS): Promise<Dictation> {
    const key = `${phone}:${createHash('sha256').update(pcm).digest('hex')}`;
    const { work } = jobs.get(key) ?? startJob(key, pcm.slice(), keepMs);
    pcm.fill(0);
    const { promise: late, reject: giveUp } = Promise.withResolvers<never>();
    const timer = setTimeout(giveUp, waitMs, new DictationError('DICTATION_PENDING'));
    try {
        const dictation = await Promise.race([late, work]);
        forget(key);
        return dictation;
    } finally {
        clearTimeout(timer);
    }
}

export async function dictationAudio(request: Request): Promise<Uint8Array> {
    const declared = Number(request.headers.get('content-length'));
    if (request.headers.get('content-type') !== 'application/octet-stream' || !(declared > 0) || declared % 2 !== 0) {
        throw new DictationError('DICTATION_INVALID');
    }
    if (declared > DICTATION_MAX_BYTES) throw new DictationError('DICTATION_TOO_LONG');
    const pcm = new Uint8Array(await request.arrayBuffer());
    if (pcm.byteLength !== declared) {
        pcm.fill(0);
        throw new DictationError('DICTATION_INVALID');
    }
    return pcm;
}

export async function dictationAvailability() {
    const { caller, subject } = reference();
    return statusSchema.parse((await localVoiceBridge().status(caller, subject)).body).availability;
}
