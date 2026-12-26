import { expandDemoIdentifiers } from '../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const voiceFile = 'lib/desktop-chat/voice-release.test.ts';
const exceptionsFile = 'scripts/privacy-sentinel-exceptions.json';
const command = fileURLToPath(new URL('./check-privacy-sentinels.mjs', import.meta.url));
const voiceTest = expandDemoIdentifiers(`const SPOKEN = [
    { speaker: 'patient' as const, text: 'Mi chiamo Nomeqaf Inventato.' },
    { speaker: 'patient' as const, text: 'Prendo il ramipril 5 milligrammi, anzi 10 milligrammi ogni mattina.' },
    { speaker: 'doctor' as const, text: 'Pressione 135 su 85.' },
];

const wire = chat.output.join('\\n');
const audit = JSON.stringify(database.prepare('SELECT * FROM audit_events').all());
for (const sentinel of [patientId, otherPatient, actor, 'CF_TEST_00000001', 'PrivateGiven', 'PrivateFamily', 'Nomeqaf', 'Inventato', 'chiamo',
    'milligrammi', 'anzi', 'mattina', 'Pressione', 'Ramipril', voiceId, first.ref, corrected.ref, caller.session]) {
    assert(!wire.includes(sentinel), 'private value on stdio: ' + sentinel);
}
for (const sentinel of ['Nomeqaf', 'Inventato', 'milligrammi', 'Pressione', 'Ramipril', voiceId]) assert(!audit.includes(sentinel), 'text in audit: ' + sentinel);
`);

function fixture(t, source = voiceTest) {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-privacy-sentinels-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root });
    const write = (file, contents) => {
        const target = path.join(root, file);
        mkdirSync(path.dirname(target), { recursive: true });
        writeFileSync(target, contents);
    };
    git('init', '--quiet');
    write(voiceFile, source);
    write(exceptionsFile, '[]');
    git('add', '.');
    git('-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.test', '-c', 'commit.gpgsign=false', 'commit', '--quiet', '-m', 'Base');
    git('update-ref', 'refs/remotes/origin/main', 'HEAD');
    const check = () => spawnSync(process.execPath, [command, '--base-ref', 'origin/main'], { cwd: root, encoding: 'utf8' });
    return { git, write, check };
}

test('rimuovere il nome dal dettato e dagli array di stdio e audit fa fallire il controllo', t => {
    const { write, check } = fixture(t);
    write(voiceFile, voiceTest
        .replace("    { speaker: 'patient' as const, text: 'Mi chiamo Nomeqaf Inventato.' },\n", '')
        .replace("'Nomeqaf', 'Inventato', 'chiamo',", '')
        .replace("'Nomeqaf', 'Inventato', ", ''));
    const result = check();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr, [
        `${voiceFile}: sentinella di riservatezza rimossa "Nomeqaf"`,
        `${voiceFile}: sentinella di riservatezza rimossa "Inventato"`,
        `${voiceFile}: sentinella di riservatezza rimossa "chiamo"`,
        `Ripristina le sentinelle oppure aggiungi un caso di test senza rimuoverle. Per una rimozione intenzionale registra file (percorso sulla base), sentinel e reason in ${exceptionsFile}.`,
        '',
    ].join('\n'));
    t.diagnostic(result.stderr.trimEnd());
});

test('una rinomina, una sentinella aggiunta e un nuovo test passano', t => {
    const { git, write, check } = fixture(t);
    const renamed = 'lib/desktop-chat/voice renamed.test.ts';
    git('mv', voiceFile, renamed);
    let result = check();
    assert.equal(result.status, 0, result.stderr);

    write(renamed, voiceTest.replace("'chiamo',", "'chiamo', 'NuovaSentinella',"));
    write('lib/desktop-chat/voice-new.test.ts', "assert(!wire.includes('NuovoCaso'));\n");
    git('add', '.');
    result = check();
    assert.equal(result.status, 0, result.stderr);

    write(renamed, voiceTest.replace("'chiamo',", ''));
    result = check();
    assert.equal(result.status, 1, result.stderr);
    assert.equal(result.stderr.split('\n')[0], `${voiceFile} -> ${renamed}: sentinella di riservatezza rimossa "chiamo"`);
});

test('protegge includes negati e doesNotMatch e ammette solo eccezioni con motivo', t => {
    const { write, check } = fixture(t, `
assert(!wire.includes('Nome'));
assert.ok(!wire.includes('Cognome') && !audit.includes(\`Dicitura\`));
assert.equal(audit.includes('Indirizzo'), false);
assert.doesNotMatch(audit, /Dettato|Referto/iu);
assert(wire.includes('metadati ammessi'));
`);
    write(voiceFile, "assert(wire.includes('Nome'));\n");
    const result = check();
    assert.equal(result.status, 1, result.stderr);
    const removed = ['Nome', 'Cognome', 'Dicitura', 'Indirizzo', '/Dettato|Referto/iu'];
    assert.deepEqual(result.stderr.trimEnd().split('\n').slice(0, -1), removed.map(sentinel =>
        `${voiceFile}: sentinella di riservatezza rimossa ${JSON.stringify(sentinel)}`));
    const exceptions = removed.map(sentinel => ({ file: voiceFile, sentinel, reason: 'Copertura trasferita in un test dedicato.' }));
    write(exceptionsFile, JSON.stringify([...exceptions, { file: voiceFile, sentinel: 'Altro', reason: ' ' }]));
    const invalid = check();
    assert.equal(invalid.status, 1, invalid.stderr);
    assert.match(invalid.stderr, /richiede file, sentinel e reason/u);

    write(exceptionsFile, JSON.stringify(exceptions));
    const approved = check();
    assert.equal(approved.status, 0, approved.stderr);
});
