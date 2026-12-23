import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import { LOCAL_VOICE_MAX_REQUEST_BYTES } from './client.mjs';
import { localVoiceBridge, type LocalVoiceReply } from './web-bridge';

const BYTES_PER_MS = 32;
export const DICTATION_MAX_BYTES = 120_000 * BYTES_PER_MS;
const DICTATION_LIMIT_MS = 180_000;
const MAX_ADMITTED = 2;
const POLL_MS = 100;
const GAP_MS = 3_000;

export const DICTATION_FAILURES = {
    DICTATION_INVALID: [400, 'L’audio ricevuto non è valido.'],
    DICTATION_TOO_LONG: [413, 'Il dettato supera i due minuti.'],
    VOICE_RECORDING_OPEN: [409, 'Sul Mac c’è una registrazione aperta. Concludila, poi riprova.'],
    DICTATION_NO_WORDS: [422, 'Il Mac non ha riconosciuto parole.'],
    DICTATION_FAILED: [502, 'Trascrizione interrotta. L’audio è ancora sull’iPhone: riprova.'],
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

async function transcribe(pcm: Uint8Array, deadline: number): Promise<Dictation> {
    const bridge = localVoiceBridge();
    const { caller, subject } = reference();
    const { id } = snapshotOf(await bridge.create(caller, { subject, mode: 'visit' }));
    const reach = async (...states: string[]) => {
        for (;;) {
            const snapshot = snapshotOf(await bridge.snapshot(caller, id, subject));
            if (states.includes(snapshot.state)) return snapshot;
            await delay(POLL_MS);
        }
    };
    const listen = async () => {
        await reach('preparing', 'recording');
        for (let block = 0; block * LOCAL_VOICE_MAX_REQUEST_BYTES < pcm.byteLength; block += 1) {
            const start = block * LOCAL_VOICE_MAX_REQUEST_BYTES;
            await bridge.audio(caller, id, subject, String(block), pcm.subarray(start, start + LOCAL_VOICE_MAX_REQUEST_BYTES));
        }
        snapshotOf(await bridge.command(caller, id, subject, 'stop'));
        return reach('review');
    };
    const expired = async () => {
        await delay(deadline - performance.now(), undefined, { ref: false });
        throw new DictationError('DICTATION_FAILED');
    };
    try {
        const { acceptedSamples, limitReached, review } = await Promise.race([listen(), expired()]);
        if (limitReached || acceptedSamples * 2 !== pcm.byteLength) throw new DictationError('DICTATION_FAILED');
        if (!review) throw new DictationError('DICTATION_NO_WORDS');
        const durationMs = pcm.byteLength / BYTES_PER_MS;
        return { durationMs, lines: review.lines, unrecognized: gapsOf(review.lines, durationMs) };
    } finally {
        await bridge.discard(caller, id, subject);
    }
}

let turn: Promise<unknown> = Promise.resolve();
let admitted = 0;

export async function transcribeDictation(pcm: Uint8Array, limitMs = DICTATION_LIMIT_MS): Promise<Dictation> {
    try {
        if (admitted >= MAX_ADMITTED) throw new DictationError('DICTATION_QUEUE_FULL');
        admitted += 1;
        const deadline = performance.now() + limitMs;
        const run = turn.then(() => transcribe(pcm, deadline));
        turn = run.catch(() => undefined);
        try { return await run; } finally { admitted -= 1; }
    } finally {
        pcm.fill(0);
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
