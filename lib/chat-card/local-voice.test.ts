import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync, readdirSync, type Dirent } from 'node:fs';
import { resolve, join, relative } from 'node:path';

const root = resolve(import.meta.dirname, '../..');

// WUL-828: la dettatura usa solo whisper. Nel codice non resta il motore
// vocale Apple; le note storiche nei docs restano.
const appleSpeechEngine = /\bimport\s+Speech\b|SFSpeech\w*|SpeechAnalyzer|SpeechTranscriber|DictationTranscriber|AssetInventory|NSSpeechRecognitionUsageDescription|webkitSpeechRecognition|\bSpeechRecognition\b|MFVoiceCreate|ChatLocalVoice|local_voice_apple|trascrizione Apple/u;
const codeRoots = ['app', 'components', 'hooks', 'lib', 'packages', 'scripts', 'e2e', 'contracts', 'plugins', 'tools', '.github', 'native'];
const skippedDirectories = new Set(['node_modules', 'target', '.next', '.build', 'build', 'DerivedData']);
const codeExtensions = /\.(?:swift|rs|m|h|ts|tsx|mts|js|mjs|cjs|json|ya?ml|plist|entitlements|pbxproj|toml|sh|py)$/u;

function codeFiles(directory: string, found: string[] = []): string[] {
    let entries: Dirent[];
    try { entries = readdirSync(directory, { withFileTypes: true }); } catch { return found; }
    for (const entry of entries) {
        const full = join(directory, entry.name);
        if (entry.isDirectory()) {
            if (!skippedDirectories.has(entry.name)) codeFiles(full, found);
        } else if (entry.isFile() && codeExtensions.test(entry.name)) {
            found.push(full);
        }
    }
    return found;
}

test('no Apple speech engine is left in the code: dictation is whisper only', () => {
    const self = resolve(import.meta.filename);
    const files = codeRoots.flatMap(directory => codeFiles(join(root, directory)));
    assert.ok(files.some(file => file.endsWith('local-voice/engine/src/whisper.rs')), 'whisper engine not scanned');
    assert.ok(files.some(file => file.endsWith('PairedPatientsWorkspaceView.swift')), 'Apple client not scanned');
    const hits = files
        .filter(file => file !== self)
        .flatMap(file => readFileSync(file, 'utf8').split('\n')
            .map((line, index) => ({ line, index }))
            .filter(({ line }) => appleSpeechEngine.test(line))
            .map(({ line, index }) => `${relative(root, file)}:${index + 1}: ${line.trim()}`));
    assert.deepEqual(hits, []);
});
