export type MicrophoneFailure = 'permission-denied' | 'unsupported';

export class MicrophoneUnavailable extends Error {
    constructor(readonly reason: MicrophoneFailure) {
        super(reason);
    }
}

export type OpenMicrophone = {
    flush(): Promise<void>;
    close(): Promise<void>;
};

/** Opens the page microphone and hands 16 kHz mono PCM s16le blocks to `onBlock`; nothing is kept after the hand-off. */
export async function openMicrophone(onBlock: (pcm: Uint8Array) => void, onEnded?: () => void): Promise<OpenMicrophone> {
    if (!navigator.mediaDevices?.getUserMedia || typeof AudioWorkletNode === 'undefined') throw new MicrophoneUnavailable('unsupported');
    const context = new AudioContext();
    const running = context.resume();
    let stream: MediaStream;
    try {
        stream = await navigator.mediaDevices.getUserMedia({ audio: { channelCount: 1, echoCancellation: false, noiseSuppression: false, autoGainControl: false } });
    } catch (error) {
        await context.close().catch(() => undefined);
        throw new MicrophoneUnavailable(error instanceof DOMException && (error.name === 'NotFoundError' || error.name === 'OverconstrainedError') ? 'unsupported' : 'permission-denied');
    }
    try {
        await context.audioWorklet.addModule('/local-voice-worklet.js');
    } catch {
        stream.getTracks().forEach((track) => track.stop());
        await context.close().catch(() => undefined);
        throw new MicrophoneUnavailable('unsupported');
    }
    const source = context.createMediaStreamSource(stream);
    const capture = new AudioWorkletNode(context, 'mediflow-local-voice-capture', { numberOfInputs: 1, numberOfOutputs: 0 });
    let flushed: (() => void) | null = null;
    capture.port.onmessage = (event: MessageEvent<{ pcm: Int16Array; final: boolean }>) => {
        const { pcm, final } = event.data;
        if (pcm.length > 0) onBlock(new Uint8Array(pcm.buffer, pcm.byteOffset, pcm.byteLength));
        if (final) { flushed?.(); flushed = null; }
    };
    source.connect(capture);
    await running;
    let closed = false;
    const tracks = stream.getAudioTracks();
    const listening = new AbortController();
    const ended = () => { listening.abort(); onEnded?.(); };
    tracks.forEach((track) => track.addEventListener('ended', ended, { signal: listening.signal }));
    navigator.mediaDevices.addEventListener('devicechange', () => void navigator.mediaDevices.enumerateDevices()
        .then((devices) => tracks.every((track) => devices.some((device) => device.groupId === track.getSettings().groupId)) || ended()), { signal: listening.signal });
    return {
        flush: () => closed ? Promise.resolve() : new Promise<void>((resolve) => {
            flushed = resolve;
            capture.port.postMessage('flush');
        }),
        async close() {
            if (closed) return;
            closed = true;
            listening.abort();
            flushed?.();
            flushed = null;
            stream.getTracks().forEach((track) => track.stop());
            source.disconnect();
            capture.port.onmessage = null;
            await context.close().catch(() => undefined);
        },
    };
}
