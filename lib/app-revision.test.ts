import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { pathToFileURL } from 'node:url';

const moduleUrl = pathToFileURL(path.resolve(import.meta.dirname, 'app-revision.ts')).href;
const builtIdentity = {
    schemaVersion: 1,
    revision: 'aaaaaaaaaaaabbbbbbbbbbbbbbbbbbbbbbbbbbbb',
    branch: 'synthetic-branch',
    worktreeHash: 'clean',
    sourceFingerprint: 'synthetic-branch@aaaaaaaaaaaa:clean',
    buildId: 'synthetic-build',
};
const forgedEnvironment = {
    MEDIFLOW_APP_REVISION: 'forged-revision', MEDIFLOW_APP_BRANCH: 'forged-branch', MEDIFLOW_APP_WORKTREE_HASH: 'forged-worktree',
    MEDIFLOW_APP_SOURCE_FINGERPRINT: 'forged@fingerprint:clean', MEDIFLOW_APP_FINGERPRINT: 'forged@fingerprint:clean',
};

function runtimeDirectory(t: TestContext, identity: unknown) {
    const directory = mkdtempSync(path.join(tmpdir(), 'mediflow-app-revision-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    if (identity !== undefined) writeFileSync(path.join(directory, 'mediflow-build-identity.json'), JSON.stringify(identity));
    return directory;
}

function servedRevision(cwd: string, environment: Record<string, string>) {
    const inherited = Object.fromEntries(['PATH', 'HOME', 'SystemRoot', 'TMPDIR', 'TEMP', 'TMP']
        .flatMap(key => process.env[key] === undefined ? [] : [[key, process.env[key] as string]]));
    const result = spawnSync(process.execPath, [...process.execArgv, '--input-type=module', '-e',
        `const m = await import(${JSON.stringify(moduleUrl)}); process.stdout.write(JSON.stringify(m.getPublicAppRevisionSummary()));`],
    { cwd, env: { ...inherited, NODE_ENV: 'production', ...environment }, encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    return JSON.parse(result.stdout) as { revision: string; sourceFingerprint: string; fingerprint: string };
}

test('uno standalone avviato senza MEDIFLOW_APP_* risponde con il fingerprint della build che ha generato le pagine statiche', t => {
    const served = servedRevision(runtimeDirectory(t, builtIdentity), { __NEXT_PRIVATE_STANDALONE_CONFIG: '{}' });
    assert.deepEqual(served, { revision: 'aaaaaaaaaaaa', sourceFingerprint: builtIdentity.sourceFingerprint, fingerprint: builtIdentity.sourceFingerprint });
});

test('nello standalone l’identità della build prevale su variabili d’ambiente diverse', t => {
    const served = servedRevision(runtimeDirectory(t, builtIdentity), { __NEXT_PRIVATE_STANDALONE_CONFIG: '{}', ...forgedEnvironment });
    assert.equal(served.fingerprint, builtIdentity.sourceFingerprint);
    assert.equal(served.revision, 'aaaaaaaaaaaa');
});

test('fuori dallo standalone la build e lo sviluppo continuano a usare MEDIFLOW_APP_*', t => {
    const served = servedRevision(runtimeDirectory(t, builtIdentity), forgedEnvironment);
    assert.equal(served.fingerprint, forgedEnvironment.MEDIFLOW_APP_FINGERPRINT);
    assert.equal(served.revision, forgedEnvironment.MEDIFLOW_APP_REVISION);
});

test('un’identità di build incompleta non viene usata', t => {
    const served = servedRevision(runtimeDirectory(t, { ...builtIdentity, sourceFingerprint: '' }), { __NEXT_PRIVATE_STANDALONE_CONFIG: '{}', ...forgedEnvironment });
    assert.equal(served.fingerprint, forgedEnvironment.MEDIFLOW_APP_FINGERPRINT);
});
