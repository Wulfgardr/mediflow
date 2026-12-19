export const VOICE_SAMPLE_RATE = 16_000;
const BLOCK = 12 * VOICE_SAMPLE_RATE;
const MAX_SECONDS = 3600;
const MAX_BYTES = 256 * 1024 * 1024;

export class AudioFileError extends Error {
    constructor(readonly reason: 'file-limit' | 'file-unreadable' | 'file-empty' | 'file-incomplete') {
        super(reason);
    }
}

export function validateRecording(bytes: number, seconds: number) {
    if (bytes > MAX_BYTES || seconds > MAX_SECONDS) throw new AudioFileError('file-limit');
    if (!bytes || !(seconds > 0)) throw new AudioFileError('file-unreadable');
}

export function verifyRecordingEnd(samples: number, received: number, limitReached: boolean) {
    if (received !== samples || (limitReached && samples !== MAX_SECONDS * VOICE_SAMPLE_RATE)) throw new AudioFileError('file-incomplete');
}

async function duration(url: string, signal: AbortSignal) {
    const media = new Audio();
    const loaded = new Promise<number>((resolve, reject) => {
        media.onloadedmetadata = () => {
            if (Number.isFinite(media.duration)) resolve(media.duration);
            else media.currentTime = MAX_SECONDS + 1;
        };
        media.onseeked = () => resolve(media.duration);
        media.onerror = () => reject(new AudioFileError('file-unreadable'));
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
        media.preload = 'metadata';
        media.src = url;
    });
    try { return await loaded; }
    finally { media.removeAttribute('src'); media.load(); }
}

export async function readRecording(file: File, url: string, signal: AbortSignal) {
    validateRecording(file.size, 1);
    const seconds = await duration(url, AbortSignal.any([signal, AbortSignal.timeout(15_000)]));
    validateRecording(file.size, seconds);
    signal.throwIfAborted();
    const bytes = await file.arrayBuffer();
    try {
        signal.throwIfAborted();
        const audio = await new OfflineAudioContext(1, 1, VOICE_SAMPLE_RATE).decodeAudioData(bytes);
        const channels = Array.from({ length: audio.numberOfChannels }, (_, index) => audio.getChannelData(index));
        const clear = () => channels.forEach(channel => channel.fill(0));
        try {
            signal.throwIfAborted();
            validateRecording(file.size, audio.duration);
            if (audio.numberOfChannels > 2 || audio.sampleRate !== VOICE_SAMPLE_RATE) throw new AudioFileError('file-unreadable');
            if (seconds - audio.duration > 1) throw new AudioFileError('file-incomplete');
            return { channels, clear, samples: audio.length };
        } catch (error) { clear(); throw error; }
    } finally { if (bytes.byteLength) new Uint8Array(bytes).fill(0); }
}

export function* pcmBlocks(channels: readonly Float32Array[]) {
    const [left, right = left] = channels;
    if (!left || !right || left.length !== right.length) throw new AudioFileError('file-unreadable');
    let audible = false;
    for (let from = 0; from < left.length; from += BLOCK) {
        const pcm = new Uint8Array(Math.min(BLOCK, left.length - from) * 2);
        const view = new DataView(pcm.buffer);
        try {
            for (let i = 0; i < pcm.length / 2; i++) {
                const amplitude = (left[from + i]! + right[from + i]!) / 2;
                if (!Number.isFinite(amplitude)) throw new AudioFileError('file-unreadable');
                const sample = Math.max(-32768, Math.min(32767, Math.round(amplitude * 32768)));
                if (sample) audible = true;
                view.setInt16(i * 2, sample, true);
            }
            yield pcm;
        } finally { pcm.fill(0); }
    }
    if (!audible) throw new AudioFileError('file-empty');
}
