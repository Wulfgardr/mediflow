import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSON_SCHEMA, load } from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const PER_PULL_REQUEST_OR_RUN = "${{ github.event_name == 'pull_request' && github.ref || github.run_id }}";
const CANCEL_ONLY_PULL_REQUESTS = "${{ github.event_name == 'pull_request' }}";
const MAIN_VERIFYING_WORKFLOWS = Object.freeze({
  'web-core.yml': 'web-core',
  'e2e.yml': 'e2e',
  'apple-native.yml': 'apple-native',
  'core-tri-os.yml': 'core-tri-os',
});

function workflow(file) {
  return load(fs.readFileSync(path.join(root, '.github', 'workflows', file), 'utf8'), { schema: JSON_SCHEMA });
}

for (const [file, prefix] of Object.entries(MAIN_VERIFYING_WORKFLOWS)) {
  test(`${file}: a newer pull request push replaces its run, while every main commit finishes its own`, () => {
    const parsed = workflow(file);
    assert.ok(parsed.on.push.branches.includes('main'));
    assert.ok(Object.hasOwn(parsed.on, 'pull_request'));
    assert.deepEqual(parsed.concurrency, {
      group: `${prefix}-${PER_PULL_REQUEST_OR_RUN}`,
      'cancel-in-progress': CANCEL_ONLY_PULL_REQUESTS,
    });
  });
}
