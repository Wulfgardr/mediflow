import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const script = path.resolve(import.meta.dirname, 'ci-install-playwright-deps.sh');

function run(failures, hosted = false) {
  const bin = fs.mkdtempSync(path.join(os.tmpdir(), 'mf-playwright-deps-'));
  try {
    const calls = path.join(bin, 'calls');
    fs.writeFileSync(path.join(bin, 'npx'), `#!/bin/bash
printf '%s\\n' "$*" >> '${calls}'
test "$(grep -c install-deps '${calls}')" -gt ${failures}
`, { mode: 0o755 });
    fs.writeFileSync(path.join(bin, 'sleep'), '#!/bin/bash\nprintf "sleep %s\\n" "$1" >> \'' + calls + '\'\n', { mode: 0o755 });
    const policy = path.join(bin, 'apt.conf.d');
    const sources = path.join(bin, 'sources.list.d');
    fs.mkdirSync(policy);
    fs.mkdirSync(sources);
    fs.writeFileSync(path.join(sources, 'ubuntu.sources'), 'URIs: http://archive.ubuntu.com/ubuntu/\n');
    fs.writeFileSync(path.join(bin, 'sudo'), `#!/bin/bash
set -eu
test "$1" = -n
shift
if [[ "$1" == mktemp ]]; then mktemp '${policy}/test-XXXXXX'
elif [[ "$1" == tee && "$2" == '${policy}'/test-* ]]; then tee "$2" '${bin}/used'
elif [[ "$1" == rm && "$4" == '${policy}'/test-* ]]; then rm -- "$4"
else exit 1
fi
`, { mode: 0o755 });
    const input = fs.readFileSync(script, 'utf8').replaceAll('/etc/apt', bin);
    const result = spawnSync('bash', ['-s'], { input, env: { PATH: `${bin}:/usr/bin:/bin`,
      RUNNER_ENVIRONMENT: hosted ? 'github-hosted' : 'self-hosted', RUNNER_OS: 'Linux' }, encoding: 'utf8' });
    assert.deepEqual(fs.readdirSync(policy), []);
    assert.equal(fs.existsSync(path.join(bin, 'used')), hosted);
    if (hosted) assert.equal(fs.readFileSync(path.join(bin, 'used'), 'utf8'),
      `Dir::Etc::sourcelist "${sources}/ubuntu.sources";\nDir::Etc::sourceparts "-";\n`);
    return { status: result.status, stdout: result.stdout, calls: fs.readFileSync(calls, 'utf8').trim().split('\n') };
  } finally {
    fs.rmSync(bin, { recursive: true, force: true });
  }
}

const INSTALL = '--no-install playwright install-deps chromium';

test('a first success installs once without a warning', () => {
  const result = run(0);
  assert.equal(result.status, 0);
  assert.deepEqual(result.calls, [INSTALL]);
  assert.doesNotMatch(result.stdout, /::warning::/u);
});

test('one transient failure is retried once, visibly, and then succeeds', () => {
  const result = run(1);
  assert.equal(result.status, 0);
  assert.deepEqual(result.calls, [INSTALL, 'sleep 10', INSTALL]);
  assert.match(result.stdout, /^::warning::Playwright system dependency installation failed\. Retrying once/mu);
});

test('a failure that persists after the single retry fails the step', () => {
  const result = run(2, true);
  assert.notEqual(result.status, 0);
  assert.deepEqual(result.calls, [INSTALL, 'sleep 10', INSTALL]);
});

test('a hosted job uses only the Ubuntu package source and restores the default after success', () => {
  const result = run(0, true);
  assert.equal(result.status, 0);
  assert.deepEqual(result.calls, [INSTALL]);
});
