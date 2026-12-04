import assert from 'node:assert/strict';
import test from 'node:test';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { scanTextForPublicSanitization } from './check-public-sanitization.mjs';

function decode(b64) {
    return Buffer.from(b64, 'base64').toString('utf8');
}

test('rejects real healthcare facility names and personal workplace tokens', () => {
    const hospital = decode('U2FuIFJhZmZhZWxl');
    const workplace = decode('RmF0ZWJlbmVmcmF0ZWxsaQ==');
    const lab = decode('U3lubGFi');
    const sample = `Header: Ospedale ${hospital}\nCalendar: ${workplace}\nLab: ${lab}`;
    const violations = scanTextForPublicSanitization(sample, 'synthetic-fixture.txt');
    assert.equal(violations.length, 3);
    assert.ok(violations.every((item) => item.rule === 'REAL_FACILITY_OR_ROLE'));
});

test('rejects real document-type fingerprints', () => {
    const fingerprint = decode('UmVmZXJ0b0NpdHRhZGlubw==');
    const violations = scanTextForPublicSanitization(`File: ${fingerprint}.pdf`, 'synthetic-fixture.txt');
    assert.equal(violations.length, 1);
    assert.equal(violations[0].rule, 'REAL_DOCUMENT_FINGERPRINT');
});

test('rejects statements evidencing real document feeding while allowing explicit prohibition statements', () => {
    const bad = decode('Q29udHJvbGxvIGxvY2FsZTogc3VsbGUgMTMgcmljZXR0ZSBiaWFuY2hlIHJlYWxpIGlsIHBhcnNlciBwYXNzYS4=');
    const badViolations = scanTextForPublicSanitization(bad, 'pr-body.md');
    assert.ok(badViolations.length >= 1);
    assert.ok(badViolations.some((item) => item.rule === 'REAL_DOCUMENT_FEEDING_EVIDENCE'));

    const allowed = decode('Tm9uIHZlcmlmaWNhdG86IHByb21lbW9yaWEgcmVhbGkgZXNjbHVzaSBwZXIgdmluY29sbyBkaSByaXNlcnZhdGV6emEu');
    const allowedViolations = scanTextForPublicSanitization(allowed, 'pr-body.md');
    assert.equal(allowedViolations.length, 0);
});

test('allows generic synthetic healthcare text', () => {
    const clean = [
        'Struttura Sanitaria Sintetica',
        'RefertoSpecialistico.pdf - Ambulatorio di prova',
        'Controllo su dati sintetici isolati, nessun dato reale.',
    ].join('\n');
    assert.deepEqual(scanTextForPublicSanitization(clean, 'clean.txt'), []);
});

test('repository guard rejects a tracked .mts fixture and accepts its clean replacement', () => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-public-sanitization-')));
    try {
        const scripts = path.join(root, 'scripts');
        mkdirSync(scripts);
        const guard = path.join(scripts, 'check-public-sanitization.mjs');
        copyFileSync(new URL('./check-public-sanitization.mjs', import.meta.url), guard);
        execFileSync('git', ['init', '--quiet'], { cwd: root });
        const fixture = path.join(root, 'fixture.mts');
        writeFileSync(fixture, "export const evidence = '" + decode('UmVmZXJ0b0NpdHRhZGlubw==') + "';\n");
        execFileSync('git', ['add', 'fixture.mts'], { cwd: root });
        const run = () => spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' });
        const rejected = run();
        assert.equal(rejected.status, 1);
        assert.match(rejected.stderr, /REAL_DOCUMENT_FINGERPRINT: fixture[.]mts:1/u);
        writeFileSync(fixture, "export const evidence = 'synthetic';\n");
        assert.equal(run().status, 0);
    } finally {
        rmSync(root, { recursive: true, force: true });
    }
});

test('rejects tracked agent instructions, home imports and new personal markers', (t) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-agent-instructions-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const add = (file, content) => {
        mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
        writeFileSync(path.join(root, file), content);
        execFileSync('git', ['add', '--', file], { cwd: root });
    };
    const scripts = path.join(root, 'scripts');
    mkdirSync(scripts);
    const guard = path.join(scripts, 'check-public-sanitization.mjs');
    copyFileSync(new URL('./check-public-sanitization.mjs', import.meta.url), guard);
    const run = () => spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' });
    add('.agents/plugins/marketplace.json', '{}\n');
    add('CONTRIBUTING.md', 'Consulta [la guida](./docs/README.md).\n');
    writeFileSync(path.join(root, 'AGENTS.md'), 'Regole locali.\n');
    assert.equal(run().status, 0);

    const prohibited = ['AGENTS.md', 'docs/CLAUDE.md', 'GEMINI.md', '.cursor/rules/local.mdc',
        'docs/.cursor/ignored', '.cursorrules', '.agents/local.txt'];
    for (const file of prohibited) add(file, 'Regole locali.\n');
    const marker = ['@', 'Codex'].join('');
    const home = ['~', '/istruzioni-locali.md'].join('');
    add('guide.md', `${'@'}${home}\n`);
    add('wrapper.mjs', `import '${home}';\n`);
    add('bootstrap', `source '${home}'\n`);
    add('fixture.extensionless', `Nota ${marker}\n`);
    const rejected = run();
    assert.equal(rejected.status, 1);
    for (const file of prohibited) assert.ok(rejected.stderr.includes(`TRACKED_AGENT_INSTRUCTIONS: ${file} `), file);
    assert.match(rejected.stderr, /PERSONAL_HOME_IMPORT: guide[.]md:1.*fuori da Git/u);
    assert.match(rejected.stderr, /PERSONAL_HOME_IMPORT: wrapper[.]mjs:1/u);
    assert.match(rejected.stderr, /PERSONAL_HOME_IMPORT: bootstrap:1/u);
    assert.match(rejected.stderr, /PERSONAL_AGENT_MARKER: fixture[.]extensionless:1.*fuori da Git/u);
    const metadata = spawnSync(process.execPath, [guard, '--stdin', '--label', 'pr'], { input: marker, encoding: 'utf8' });
    assert.equal(metadata.status, 1);
    assert.match(metadata.stderr, /PERSONAL_AGENT_MARKER: pr:1/u);
});

test('rejects a home import and allows an ordinary repository import', () => {
    const source = target => ['source ', target].join('');
    assert.deepEqual(scanTextForPublicSanitization(source('./scripts/setup.sh'), 'bootstrap.sh'), []);
    for (const target of [['$HOME', '/local.sh'], ['/Users', '/example/local.sh'], ['/home', '/example/local.sh']]) {
        assert.deepEqual(scanTextForPublicSanitization(source(target.join('')), 'bootstrap.sh'), [
            { file: 'bootstrap.sh', line: 1, rule: 'PERSONAL_HOME_IMPORT' },
        ]);
    }
});
