import assert from 'node:assert/strict';
import test from 'node:test';
import { AudioFileError, pcmBlocks, validateRecording, verifyRecordingEnd, VOICE_SAMPLE_RATE } from './audio-file.ts';

test('il limite del servizio coincide con la fine del file solo a un’ora e con tutti i campioni', () => {
    const hour = 3600 * VOICE_SAMPLE_RATE;
    verifyRecordingEnd(hour, hour, true);
    verifyRecordingEnd(hour - 1, hour - 1, false);
    assert.throws(() => verifyRecordingEnd(hour, hour - 1, true), /file-incomplete/u);
    assert.throws(() => verifyRecordingEnd(hour - 1, hour - 1, true), /file-incomplete/u);
    assert.throws(() => verifyRecordingEnd(hour - 1, hour, false), /file-incomplete/u);
});

test('audio stereo in blocchi PCM mono limitati, con saturazione e pulizia anche dopo il primo blocco', () => {
    const size = VOICE_SAMPLE_RATE * 12;
    const left = new Float32Array(size + 3);
    const right = new Float32Array(size + 3);
    left.set([-1, 2, 0.5, 1, -1]);
    right.set([-1, 2, -0.5, 0, 0]);
    const blocks = pcmBlocks([left, right]);
    const first = blocks.next().value;
    assert.ok(first);
    assert.equal(first.length, size * 2);
    assert.deepEqual([...new Int16Array(first.buffer).slice(0, 5)], [-32768, 32767, 0, 16384, -16384]);
    const second = blocks.next().value;
    assert.ok(second);
    assert.equal(second.length, 6);
    assert.ok(first.every(x => x === 0));
    assert.equal(blocks.next().done, true);
    const mono = pcmBlocks([left]);
    const partial = mono.next().value;
    assert.ok(partial);
    mono.return();
    assert.ok(partial.every(x => x === 0));
});

test('file vuoto, troppo grande, incoerente o senza segnale non producono una visita', () => {
    assert.throws(() => validateRecording(0, 0), AudioFileError);
    assert.throws(() => validateRecording(1024, 3601), /file-limit/u);
    assert.throws(() => validateRecording(257 * 1024 * 1024, 5), /file-limit/u);
    assert.throws(() => [...pcmBlocks([new Float32Array([NaN])])], /file-unreadable/u);
    assert.throws(() => [...pcmBlocks([new Float32Array(10)])], /file-empty/u);
    assert.throws(() => [...pcmBlocks([new Float32Array(10), new Float32Array(9)])], /file-unreadable/u);
    assert.throws(() => pcmBlocks([Float32Array.of(0.5), Float32Array.of(0.5, 1)]).next(), /file-unreadable/u);
});
