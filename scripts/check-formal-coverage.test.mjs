import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { checkFormalCoverage } from './check-formal-coverage.mjs';

const source = 'lib/source.ts';
const contents = 'export const original = 1;\n';
const digest = createHash('sha256').update(contents).digest('hex');
const modelDir = 'docs/formal/example';
const manifestName = `${modelDir}/coverage.json`;

function fixture(t) {
    const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-formal-coverage-')));
    t.after(() => fs.rmSync(root, { force: true, recursive: true }));
    fs.mkdirSync(path.join(root, 'lib'));
    fs.mkdirSync(path.join(root, modelDir), { recursive: true });
    fs.writeFileSync(path.join(root, source), contents);
    return root;
}

function writeManifest(root, coverage, file = manifestName) {
    fs.writeFileSync(path.join(root, file), JSON.stringify(coverage));
}

test('discovers both coverage.json and named coverage maps', (t) => {
    const root = fixture(t);
    const files = { [source]: digest };
    const filesSha256 = createHash('sha256').update(`${source}\t${digest}\n`).digest('hex');
    writeManifest(root, { files, filesSha256 });
    writeManifest(root, { files, verificationInputs: [`${modelDir}/`] }, `${modelDir}/additional-coverage.json`);
    assert.equal(checkFormalCoverage(root), 2);
});

test('rejects a symbol change in covered code, then passes after restoration', (t) => {
    const root = fixture(t);
    writeManifest(root, { files: { [source]: digest } });
    fs.writeFileSync(path.join(root, source), contents.replace('original', 'renamed'));
    assert.throws(() => checkFormalCoverage(root), /coverage\.json: formal coverage drift in lib\/source\.ts/u);
    fs.writeFileSync(path.join(root, source), contents);
    assert.equal(checkFormalCoverage(root), 1);
});

test('rejects a map that names a missing file or verification input', (t) => {
    const root = fixture(t);
    writeManifest(root, { files: { 'lib/missing.ts': digest } });
    assert.throws(() => checkFormalCoverage(root), /coverage\.json: missing path lib\/missing\.ts/u);
    writeManifest(root, { files: { [source]: digest }, verificationInputs: ['lib/missing.test.ts'] });
    assert.throws(() => checkFormalCoverage(root), /coverage\.json: missing path lib\/missing\.test\.ts/u);
});

test('rejects stale aggregate hashes and empty maps', (t) => {
    const root = fixture(t);
    writeManifest(root, { files: { [source]: digest }, filesSha256: digest });
    assert.throws(() => checkFormalCoverage(root), /coverage\.json: filesSha256 differs/u);
    writeManifest(root, { files: {} });
    assert.throws(() => checkFormalCoverage(root), /coverage\.json: expected a nonempty files mapping/u);
});
