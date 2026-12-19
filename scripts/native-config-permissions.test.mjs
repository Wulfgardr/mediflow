import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

function writeNativeConfig(t, token, prepare = () => {}) {
    const dir = mkdtempSync(join(tmpdir(), 'synthetic-native-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    prepare(dir);
    const script = readFileSync('scripts/native-setup.sh', 'utf8');
    const config = script.slice(script.indexOf('CONFIG_DIR='), script.indexOf('write_runtime_status()'));
    execFileSync('/bin/bash', ['-ec', 'is_loopback_host() { return 0; }\numask 022\n' + config], { env: {
        PATH: '/usr/bin:/bin', DATA_DIR: dir, DB_PATH: join(dir, 'absent'), ...(token ? { MEDIFLOW_LOCAL_API_TOKEN: token } : {}),
        PIN: 'synthetic', PORT: '3443', BIND_HOST: '127.0.0.1', BASH_ENV: '/dev/null',
    } });
    return { dir, config: join(dir, 'native-config.json') };
}

for (const existing of [false, true]) test(`native config is private, existing=${existing}`, { skip: process.platform === 'win32' }, t => {
    const { config } = writeNativeConfig(t, 'synthetic', dir => {
        if (existing) writeFileSync(join(dir, 'native-config.json'), '{}', { mode: 0o644 });
    });
    assert.equal(statSync(config).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).token, 'synthetic');
});

test('a generated local API token is private and matches the native config', { skip: process.platform === 'win32' }, t => {
    const { dir, config } = writeNativeConfig(t, null);
    const tokenFile = join(dir, 'local-api-token');
    assert.equal(statSync(tokenFile).mode & 0o777, 0o600);
    assert.equal(JSON.parse(readFileSync(config, 'utf8')).token, readFileSync(tokenFile, 'utf8').trim());
});
