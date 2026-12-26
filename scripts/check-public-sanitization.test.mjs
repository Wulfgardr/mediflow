import assert from 'node:assert/strict';
import test from 'node:test';
import { demoIdentifier, expandDemoIdentifiers, maskDemoIdentifiers } from '../lib/fixtures/demo-identifiers.mjs';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync, spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { assertSafeDemoText, scanTextForPublicSanitization } from './check-public-sanitization.mjs';

function installGuard(root) {
    const scripts = path.join(root, 'scripts');
    mkdirSync(path.join(scripts, 'fixtures'), { recursive: true });
    const guard = path.join(scripts, 'check-public-sanitization.mjs');
    copyFileSync(new URL('./check-public-sanitization.mjs', import.meta.url), guard);
    const labels = 'fixtures/public-name-labels.json';
    copyFileSync(new URL(labels, import.meta.url), path.join(scripts, labels));
    return guard;
}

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
        const guard = installGuard(root);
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
        const privateName = 'document_' + demoIdentifier(1) + '.pdf';
        writeFileSync(path.join(root, privateName), '');
        execFileSync('git', ['add', privateName], { cwd: root });
        const blocked = run();
        assert.equal(blocked.status, 1);
        assert.match(blocked.stderr, /PATIENT_IDENTIFIER_IN_PATH/u);
        assert.ok(!blocked.stderr.includes(privateName));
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
    const guard = installGuard(root);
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

test('rejects tax codes including synthetic locations without echoing the value', () => {
    const code = demoIdentifier(1);
    for (const value of [code, code.toLowerCase(), code.slice(0, 6) + 'LM' + code.slice(8)]) {
        assert.deepEqual(scanTextForPublicSanitization('test\n' + value, 'fixture.json'), [
            { file: 'fixture.json', line: 2, rule: 'PATIENT_TAX_CODE' },
        ]);
    }
    assert.deepEqual(scanTextForPublicSanitization('const defaultServerURL = null', 'app.ts'), []);
    for (const location of ['X000', 'A000', 'Z999']) {
        assert.deepEqual(scanTextForPublicSanitization(code.slice(0, 11) + location + code.slice(15), 'fixture.json'), [
            { file: 'fixture.json', line: 1, rule: 'PATIENT_TAX_CODE' },
        ]);
    }
});

test('requires numbered placeholders for patient examples in the demo and screenshot generators', () => {
    const apple = 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/AppleFoundationDemoMode.swift';
    const captures = 'scripts/capture-readme-screenshots.mjs';
    for (const [file, text] of [[apple, 'Seed(first: "Demo", last: "Unnumbered")'], [captures, "firstName: 'Anonymous', lastName: 'Case 001'"]]) {
        assert.deepEqual(scanTextForPublicSanitization(text, file), [{ file, line: 1, rule: 'DEMO_PATIENT_NAME' }]);
    }
    assert.deepEqual(scanTextForPublicSanitization('Seed(first: "Demo", last: "Case 003")', apple), []);
    assert.deepEqual(scanTextForPublicSanitization("firstName: 'Demo', lastName: 'Case 001'", captures), []);
});

test('rejects temporary identifiers including the all-zero sequence', () => {
    for (const prefix of ['STP', 'eni']) {
        assert.throws(() => assertSafeDemoText(prefix + ' ' + '0'.repeat(13)), /An identifier is visible/u);
        const sample = prefix + '9'.repeat(13);
        assert.deepEqual(scanTextForPublicSanitization('record_' + sample + '.pdf', 'fixture.json'), [
            { file: 'fixture.json', line: 1, rule: 'PATIENT_TEMPORARY_ID' },
        ]);
        assert.deepEqual(scanTextForPublicSanitization(prefix + '0'.repeat(13), 'fixture.json'), [
            { file: 'fixture.json', line: 1, rule: 'PATIENT_TEMPORARY_ID' },
        ]);
    }
});

test('keeps prescription and health card numbers out of examples, including screenshots', () => {
    for (const marker of ['NRE_TEST_000001', 'NRE_TEST_000012', 'TEAM_TEST_0000000004']) {
        const sample = expandDemoIdentifiers(marker);
        assert.notEqual(sample, marker);
        assert.equal(maskDemoIdentifiers(sample), marker);
        assert.doesNotThrow(() => assertSafeDemoText(marker));
        assert.deepEqual(scanTextForPublicSanitization(marker, 'record.txt'), []);
        assert.throws(() => assertSafeDemoText(sample), /^Error: An identifier is visible in the demonstration\.$/u);
        assert.deepEqual(scanTextForPublicSanitization(sample, 'record.txt'), [
            { file: 'record.txt', line: 1, rule: 'PATIENT_DOCUMENT_NUMBER' },
        ]);
    }
});

test('rejects visually similar Greek and Cyrillic letters, even escaped in source', () => {
    const code = demoIdentifier(1);
    const index = code.lastIndexOf('X');
    assert.ok(index >= 0);
    for (const letter of ['Х', 'χ', '\\u0425', '\\u{03a7}']) {
        const sample = code.slice(0, index) + letter + code.slice(index + 1);
        assert.throws(() => assertSafeDemoText(sample), /^Error: An identifier is visible in the demonstration\.$/u);
        assert.deepEqual(scanTextForPublicSanitization(sample, 'record.json'), [
            { file: 'record.json', line: 1, rule: 'PATIENT_TAX_CODE' },
        ]);
    }
});

test('rejects malformed examples with missing initials or an invalid month', () => {
    const sample = demoIdentifier(1);
    const variants = [sample.slice(1), sample.slice(2), sample.slice(0, 8) + 'J' + sample.slice(9)];
    for (const value of variants) {
        assert.throws(() => assertSafeDemoText(value), /^Error: An identifier is visible in the demonstration\.$/u);
        assert.deepEqual(scanTextForPublicSanitization(value, 'record.json'), [
            { file: 'record.json', line: 1, rule: 'PATIENT_TAX_CODE' },
        ]);
    }
});

test('rejects spaced, width-normalized and transcribed identifiers without quoting them', () => {
    const compact = demoIdentifier(1);
    const groups = [compact.slice(0, 6), compact.slice(6, 11), compact.slice(11)];
    const wide = [...compact].map(char => String.fromCharCode(char.charCodeAt(0) + 0xfee0)).join('');
    const variants = [groups.join('-'), groups.join(' '), groups.join('\u200B'), groups.join('\\u200B'),
        [...compact].join('.'), [...compact].join(' '), groups.join('\\n'), groups.join('\n'),
        compact.replace('01', 'O1'), compact.replace('01', '0I'), wide];
    for (const value of variants) {
        assert.throws(() => assertSafeDemoText(value), /^Error: An identifier is visible in the demonstration\.$/u);
        assert.deepEqual(scanTextForPublicSanitization('test\n' + value, 'record.json'), [
            { file: 'record.json', line: 2, rule: 'PATIENT_TAX_CODE' },
        ]);
    }
    for (const prefix of ['STP', 'eni']) {
        assert.throws(() => assertSafeDemoText(prefix + ' ' + '0'.repeat(13)), /An identifier is visible/u);
        assert.deepEqual(scanTextForPublicSanitization(prefix + ' ' + '0'.repeat(13), 'record.json'), [
            { file: 'record.json', line: 1, rule: 'PATIENT_TEMPORARY_ID' },
        ]);
    }
    assert.deepEqual(scanTextForPublicSanitization('Demo Case 004, CF_TEST_00000004', 'record.json'), []);
});

test('rejects fully alphabetic tax identifiers without flagging software terms or ordinary phrases', () => {
    const code = demoIdentifier(1).replace(/\d/gu, digit => 'LMNPQRSTUV'[Number(digit)]);
    const labels = [code, code.toLowerCase(), [...code].join(' '), [...code].join('\u200b'), [code.slice(0, 6), code.slice(6, 11), code.slice(11)].join('-')];
    assert.doesNotThrow(() => assertSafeDemoText('Demo Case 001, CF_TEST_001'));
    for (const text of labels) {
        assert.throws(() => assertSafeDemoText(text), /An identifier is visible/u);
        assert.deepEqual(scanTextForPublicSanitization(text, 'case.md'), [{ file: 'case.md', line: 1, rule: 'PATIENT_TAX_CODE' }]);
    }
    assert.deepEqual(scanTextForPublicSanitization('mobile-visit-close, withCurrentEntry, uno due tre quattro', 'example.txt'), []);
});

test('rejects an identifier split over adjacent strings without quoting either half', () => {
    const letters = demoIdentifier(1).replace(/\d/gu, digit => 'LMNPQRSTUV'[Number(digit)]);
    const samples = [[demoIdentifier(1), 'PATIENT_TAX_CODE'], [letters, 'PATIENT_TAX_CODE'], ['STP' + '0'.repeat(13), 'PATIENT_TEMPORARY_ID']];
    for (const [sample, rule] of samples) {
        for (const separator of ['",\n      "', "' + '", '`, `']) {
            const input = 'header\n"' + sample.slice(0, 8) + separator + sample.slice(8) + '"';
            assert.deepEqual(scanTextForPublicSanitization(input, 'cases.json'), [{ file: 'cases.json', line: 2, rule }]);
        }
    }
    assert.deepEqual(scanTextForPublicSanitization('["Demo", "Case 001", "CF_TEST_001"]', 'cases.json'), []);
});

test('guards screenshots and source files against Unicode formatting inside identifiers', () => {
    const fields = [[demoIdentifier(1)], ['STP', '0'.repeat(13)], ['eni', '0'.repeat(13)]];
    const separators = ['\u2063', '\u034f', '\u0600', '\u180e', '\u202a', '\u2069', '\ufe0f', '\u{e0100}', '\u{e0041}', '\\u2063', '\\u{34f}', '\\udb40\\udd00', '\\xAD'];
    for (const parts of fields) {
        const expected = parts.length === 2 ? 'PATIENT_TEMPORARY_ID' : 'PATIENT_TAX_CODE';
        for (const separator of separators) {
            const value = [...parts.join('')].join(separator);
            assert.throws(() => assertSafeDemoText(value), /^Error: An identifier is visible in the demonstration\.$/u);
            assert.deepEqual(scanTextForPublicSanitization('row\n' + value, 'example.md'), [
                { file: 'example.md', line: 2, rule: expected },
            ]);
        }
    }
    assert.doesNotThrow(() => assertSafeDemoText('Demo\u2063 Case 002, CF_TEST_002, \\u{FFFFFF}'));
});

test('README capture reads the final page before writing any screenshot, including optional cases', async () => {
    const { capture } = await import('./capture-readme-screenshots.mjs');
    const synthetic = [...demoIdentifier(1)].join('\u2063');
    const events = [];
    let text = 'Demo Case 001';
    const expected = { waitFor: async () => {} };
    const page = {
        goto: async () => {},
        getByTestId: () => expected,
        getByText: value => ({ first: () => ({
            waitFor: async () => { if (value === 'late') text = synthetic; },
        }) }),
        waitForFunction: async () => {},
        locator: selector => ({
            innerText: async () => { assert.equal(selector, 'body'); events.push('inspect'); return text; },
        }),
        screenshot: async () => { events.push('write'); },
    };
    const take = options => capture(page, '/', 'testid:demo', 'demo.png', options);
    await assert.rejects(take({ diagnosis: 'late' }), /An identifier is visible/u);
    await assert.rejects(take({ required: false }), /An identifier is visible/u);
    assert.deepEqual(events, ['inspect', 'inspect']);
    text = 'Demo Case 001';
    await take();
    assert.deepEqual(events, ['inspect', 'inspect', 'inspect', 'write']);
});

test('literal names in ordinary tests, imports and native fixtures use reviewed labels', () => {
    const undisclosed = ['Unreviewed', 'Value'].join('');
    for (const key of ['firstName', 'lastName', 'givenName', 'familyName', 'patientName', 'first_name', 'last_name', 'patientFirstName', 'patientLastName']) {
        for (const [file, sample] of [
            ['lib/identity.test.ts', `{ ${key}: '${undisclosed}' }`],
            ['e2e/patient.spec.ts', `{ ${key}:\n  \`${undisclosed}\` }`],
            ['native/PatientTests.swift', `Seed(${key}: "${undisclosed}")`],
            ['samples/import.json', JSON.stringify({ [key]: undisclosed })],
            ['lib/import.test.ts', `{ ${key}: "${undisclosed.slice(0, 2)}\\u200B${undisclosed.slice(2)}" }`],
        ]) {
            const findings = scanTextForPublicSanitization(sample, file);
            assert.deepEqual(findings, [{ file, line: 1, rule: 'PATIENT_NAME_LITERAL' }]);
            assert.ok(!JSON.stringify(findings).includes(undisclosed));
        }
    }
    for (const sample of ['Generico', 'Generica', 'Generici', 'Caso 007', 'Demo', 'Prova', 'Esempio', 'Test 042']) {
        assert.deepEqual(scanTextForPublicSanitization(JSON.stringify({ firstName: sample, lastName: sample }), 'lib/input.test.ts'), []);
    }
});

test('the command rejects a tracked test with an unreviewed label without printing it', (t) => {
    const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'mediflow-names-')));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    execFileSync('git', ['init', '--quiet'], { cwd: root });
    const guard = installGuard(root);
    const file = 'admission.test.ts';
    const value = ['Unreviewed', 'Value'].join('');
    const run = (label) => {
        writeFileSync(path.join(root, file), `const example = ${JSON.stringify({ firstName: label, lastName: 'Generici' })};\n`);
        execFileSync('git', ['add', file], { cwd: root });
        return spawnSync(process.execPath, [guard], { cwd: root, encoding: 'utf8' });
    };
    const rejected = run(value);
    assert.equal(rejected.status, 1);
    assert.match(rejected.stderr, /PATIENT_NAME_LITERAL/u);
    assert.ok(!(rejected.stdout + rejected.stderr).includes(value));
    assert.equal(run('Generico').status, 0);
});
