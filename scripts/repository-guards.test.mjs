import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { JSON_SCHEMA, load } from 'js-yaml';
import { guardCall, guardJob, guardManifest, guardScript, guardWorkflow, repositoryGuardBinding, repositoryGuardGroups } from './repository-guards.mjs';

const read = file => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const workflow = read(guardWorkflow);
const { scripts } = JSON.parse(read('package.json'));

test('CI invokes the same npm entry point once, after dependency setup', () => {
    assert.equal(repositoryGuardBinding(workflow, scripts).run, guardCall);
    const groups = repositoryGuardGroups(read(guardManifest));
    assert.deepEqual(groups.find(group => group.includes('npm run check:database-import-boundary')), [
        'npm run check:database-import-boundary',
        'npm run test:database-import-boundary',
    ]);
    assert.deepEqual(groups.find(group => group.includes('npm run test:privacy-sentinels')), [
        'npm run check:privacy-sentinels -- --base-ref origin/main',
        'npm run test:privacy-sentinels',
    ]);
    const commands = groups.flat().filter(command => command.startsWith('npm run '));
    assert.ok(commands.length > 0);
    for (const command of commands) {
        assert.ok(scripts[command.split(' ')[2]], command);
    }
});

test('rejects a bypass, an extra npm command, an optional job, or a changed npm entry point', () => {
    for (const mutate of [
        (job, step) => { step.run = 'npm run check:database-import-boundary'; },
        job => { job.steps.push({ run: 'npm run test:database-import-boundary' }); },
        (job, step) => { step.if = false; },
        (job, step) => { step['continue-on-error'] = true; },
        job => { job.steps = job.steps.filter(step => step.id !== 'install'); },
    ]) {
        const fixture = load(workflow, { schema: JSON_SCHEMA });
        const job = fixture.jobs[guardJob];
        mutate(job, job.steps.find(step => step.run === guardCall));
        assert.throws(() => repositoryGuardBinding(JSON.stringify(fixture), scripts), /deve eseguire una sola volta/u);
    }
    assert.throws(() => repositoryGuardBinding(workflow, { ...scripts, [guardScript]: 'node altro.mjs' }), /Atteso/u);
});
