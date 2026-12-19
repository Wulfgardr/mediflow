import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { JSON_SCHEMA, load } from 'js-yaml';

const root = path.resolve(import.meta.dirname, '..');
const workflowsDir = path.join(root, '.github', 'workflows');
const GITHUB_DEFAULT_JOB_MINUTES = 360;
const LONGEST_ALLOWED_JOB_MINUTES = 90;

const workflows = fs.readdirSync(workflowsDir).filter(name => /\.ya?ml$/u.test(name)).sort();

test('every workflow is inspected', () => {
  assert.ok(workflows.length >= 12);
});

for (const file of workflows) {
  test(`${file}: every job stops at its own bound, far below the ${GITHUB_DEFAULT_JOB_MINUTES}-minute GitHub default`, () => {
    const workflow = load(fs.readFileSync(path.join(workflowsDir, file), 'utf8'), { schema: JSON_SCHEMA });
    for (const [id, job] of Object.entries(workflow.jobs)) {
      const minutes = job['timeout-minutes'];
      assert.ok(Number.isInteger(minutes) && minutes > 0 && minutes <= LONGEST_ALLOWED_JOB_MINUTES,
        `${file} ${id}: timeout-minutes ${JSON.stringify(minutes)}`);
    }
  });
}
