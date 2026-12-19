import type { Page } from '@playwright/test';

export type SyntheticSound = ({ tone: number } | { pcm16k: string }) & { openingMs?: number };

/** The page microphone becomes a synthetic source: a tone, or 16 kHz PCM spoken by `say`. */
export async function syntheticMicrophone(page: Page, sound: SyntheticSound) {
    await page.addInitScript((input) => {
        const devices = navigator.mediaDevices;
        const original = devices.getUserMedia.bind(devices);
        const tracks: MediaStreamTrack[] = [];
        (window as unknown as { mediflowSyntheticTracks: MediaStreamTrack[] }).mediflowSyntheticTracks = tracks;
        devices.getUserMedia = async (constraints) => {
            if (!constraints?.audio) return original(constraints);
            if (input.openingMs) await new Promise((resolve) => setTimeout(resolve, input.openingMs));
            const context = new AudioContext();
            const output = context.createMediaStreamDestination();
            if ('tone' in input) {
                const tone = context.createOscillator();
                const level = context.createGain();
                tone.frequency.value = input.tone;
                level.gain.value = 0.35;
                tone.connect(level).connect(output);
                tone.start();
            } else {
                const bytes = Uint8Array.from(atob(input.pcm16k), (character) => character.charCodeAt(0));
                const samples = new Int16Array(bytes.buffer);
                const buffer = context.createBuffer(1, samples.length, 16_000);
                const channel = buffer.getChannelData(0);
                for (let index = 0; index < samples.length; index += 1) channel[index] = samples[index] / 0x8000;
                const voice = context.createBufferSource();
                voice.buffer = buffer;
                voice.connect(output);
                voice.start();
            }
            await context.resume();
            const [track] = output.stream.getAudioTracks();
            tracks.push(track);
            const stop = track.stop.bind(track);
            track.stop = () => { stop(); void context.close(); };
            return output.stream;
        };
    }, sound);
}

export async function syntheticPatient(page: Page, lastName: string, firstName = 'Voce', birthDate = '1960-01-01'): Promise<string> {
    return page.evaluate(async (identity) => {
        const response = await fetch('/api/patients', { method: 'POST', headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ ...identity, taxCode: `VCE${crypto.randomUUID().replaceAll('-', '').slice(0, 13)}` }) });
        if (response.status !== 201) throw new Error(`Synthetic patient: ${response.status}`);
        return (await response.json() as { id: string }).id;
    }, { firstName, lastName, birthDate });
}

export async function liveSyntheticTracks(page: Page): Promise<number> {
    return page.evaluate(() => ((window as unknown as { mediflowSyntheticTracks?: MediaStreamTrack[] }).mediflowSyntheticTracks ?? [])
        .filter((track) => track.readyState === 'live').length);
}

export function wavAudio(pcm: Buffer, rate = 16_000, channels = 1) {
    const header = Buffer.alloc(44);
    header.write('RIFF');
    header.writeUInt32LE(pcm.length + 36, 4);
    header.write('WAVEfmt ', 8);
    header.writeUInt32LE(16, 16);
    header.writeUInt16LE(1, 20);
    header.writeUInt16LE(channels, 22);
    header.writeUInt32LE(rate, 24);
    header.writeUInt32LE(rate * channels * 2, 28);
    header.writeUInt16LE(channels * 2, 32);
    header.writeUInt16LE(16, 34);
    header.write('data', 36);
    header.writeUInt32LE(pcm.length, 40);
    return { name: 'registrazione-privata.wav', mimeType: 'audio/wav', buffer: Buffer.concat([header, pcm]) };
}
