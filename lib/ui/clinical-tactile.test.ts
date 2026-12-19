import assert from 'node:assert/strict';
import test from 'node:test';
import { decisionBusy } from '@/app/da-decidere/decision-busy';
import { clinicalInkMs, navigationIntent } from './clinical-tactile';

test('navigation waits for sustained pointer or keyboard intent, cancels on exit and retires with its link', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let reads = 0;
    const intent = navigationIntent(() => { reads++; });
    intent.enter('pointer');
    t.mock.timers.tick(80);
    intent.leave('pointer');
    t.mock.timers.tick(100);
    assert.equal(reads, 0);
    intent.enter('focus');
    t.mock.timers.tick(50);
    intent.enter('pointer');
    intent.leave('focus');
    t.mock.timers.tick(39);
    assert.equal(reads, 0);
    t.mock.timers.tick(1);
    assert.equal(reads, 1);
    intent.enter('focus');
    t.mock.timers.tick(100);
    assert.equal(reads, 1);
    intent.leave('pointer');
    intent.leave('focus');
    intent.enter('focus');
    intent.cancel();
    t.mock.timers.tick(100);
    assert.equal(reads, 1);
});

test('the dry ink receipt stays on screen without holding the next decision', t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    let feedback: { phase: 'saving' | 'committed' } | null = { phase: 'saving' };
    assert.equal(decisionBusy(false, feedback), true);
    feedback = { phase: 'committed' };
    setTimeout(() => { feedback = null; }, clinicalInkMs);
    assert.equal(decisionBusy(false, feedback), false);
    assert.equal(decisionBusy(true, feedback), true);
    t.mock.timers.tick(clinicalInkMs - 1);
    assert.deepEqual(feedback, { phase: 'committed' });
    t.mock.timers.tick(1);
    assert.equal(feedback, null);
    assert.equal(decisionBusy(false, feedback), false);
});
