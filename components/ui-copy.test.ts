import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

type CopyChange = { file: string; removed: string[]; added: string[] };
const root = path.resolve(import.meta.dirname, '..');
const productRoot = process.env.MEDIFLOW_COPY_ROOT ?? root;
const read = (file: string) => fs.readFileSync(path.join(productRoot, file), 'utf8');
for (const surface of ['web', 'apple']) {
    const rows = JSON.parse(execFileSync(process.execPath, ['scripts/ui-copy-census.mjs', `--surface=${surface}`, '--all'], { cwd: root, env: process.env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 })) as { file: string; text: string }[];
    const changes = JSON.parse(fs.readFileSync(path.join(root, `scripts/fixtures/wul825-${surface}-copy.json`), 'utf8')) as CopyChange[];
    for (const change of changes) test(`${surface} visible copy: ${change.file}`, () => {
        const visible = new Set(rows.filter(row => row.file === change.file).map(row => row.text));
        for (const text of change.added) assert.ok(visible.has(text), `missing: ${text}`);
        for (const text of change.removed) assert.ok(!visible.has(text), `retired: ${text}`);
    });
    if (surface === 'web') test('backup screens keep plain Italian instead of the retired jargon', () => {
        const backup = rows.filter(row => /^components\/backup-(?:scheduler|restore)-ui\.tsx$/.test(row.file));
        assert.ok(backup.some(row => row.text === 'Salva pianificazione'));
        for (const row of backup) assert.doesNotMatch(row.text, /schedulazione|scheduling|runner headless|keep-last-N|retention|artifact|Preflight|Data dir|Database target|\b(?:PASS|FAIL)\b|\be (?:disponibile|limitata)\b/i, `${row.file}:${row.text}`);
    });
    if (surface === 'web') test('settings screens keep plain Italian instead of internal jargon', () => {
        const settings = rows.filter(row => /^(?:app|components)\/settings\//.test(row.file));
        assert.ok(settings.some(row => row.text === 'Impostazioni salvate.'));
        for (const row of settings) assert.doesNotMatch(row.text, /hard delete|client paired|IA plane|edit post-create|schedulazion|runner headless|keep-last-N|shell nativa|app(?:licazione)? nativa/i, `${row.file}:${row.text}`);
    });
    test(`${surface} has no retired visible names`, () => {
        assert.equal(execFileSync(process.execPath, ['scripts/ui-copy-census.mjs', `--surface=${surface}`, '--check'], { cwd: root, env: process.env, encoding: 'utf8' }).trim(), '[]');
    });
}

test('patient proposal keeps source review and removes repeated chart reassurance', () => {
    const source = read('components/ai-patient-insight.tsx');
    assert.match(source, /PATIENT_INSIGHT_REVIEW_NOTICE/);
    const proposal = source.slice(source.indexOf('data-testid="patient-insight-review-proposal"'), source.indexOf('title="Dettagli di verifica"'));
    assert.doesNotMatch(proposal, /cartella.*(?:invariata|non cambia)/);
    assert.doesNotMatch(source, /La cartella non cambia|Generazione manuale|0 scritture/);
});

test('context bytes and fingerprint are inside Details at the context consent', () => {
    const source = read('components/function-models/function-model-picker.tsx');
    assert.match(source, /<Disclosure title="Dettagli">\s*<p>Testo preparato con dati oscurati · \{view.disclosure.payloadBytes\} byte<\/p>\s*<p>Impronta del contesto<\/p><code[^>]*>\{view.disclosure.payloadSha256\}<\/code>\s*<\/Disclosure>/);
    assert.equal(source.split('può conservarlo secondo le condizioni di ChatGPT').length - 1, 1);
});



test('Apple consent, details and unavailable therapies keep one visible decision', () => {
    const ordinary = read('native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/NativeOrdinaryViews.swift');
    assert.match(ordinary, /DisclosureGroup\("Dettagli"/);
    assert.equal(ordinary.split('Autorizzi l’invio a OpenAI').length - 1, 1);
    assert.doesNotMatch(read('native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientTherapiesSection.swift'), /NativeTreatmentReasoningView\(/);
    for (const name of ['NativeFabricViews', 'NativeOrdinaryViews']) {
        assert.doesNotMatch(read(`native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/${name}.swift`), /La cartella non cambia\./);
    }
    assert.match(read('native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/NativeFabricViews.swift'), /DisclosureGroup\("Dettagli tecnici"\)/);
});
