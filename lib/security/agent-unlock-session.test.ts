import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';

test('retirement and observed expiry release only the owning session’s ticket and shared gestures', async t => {
    t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
    const { issueSyntheticWebSessionContext } = await import('./web-auth-lifecycle-owner-test-fixture.ts');
    const { resolve, retire } = await import('./web-auth-lifecycle-owner-adapter.ts');
    const { beginAgentUnlock, confirmAgentUnlock, confirmSharedAgentUnlock } = await import('./agent-unlock-session.ts');
    const registry = (globalThis as typeof globalThis & { mediflowAgentUnlocks: Map<unknown, unknown> }).mediflowAgentUnlocks;
    const baseline = registry.size;
    const actor = randomUUID();
    const user = { id: actor, username: actor, role: 'admin' };
    let issued = 0;
    const issue = () => { issued++; };
    function open(label: string) {
        const { session, controlId } = issueSyntheticWebSessionContext(user, label);
        const ticket = beginAgentUnlock(session.id, controlId);
        assert.ok(ticket);
        assert.equal(confirmAgentUnlock(ticket, session.id, user.id, issue), true);
        assert.equal(confirmSharedAgentUnlock('shared', session.id, controlId, user.id, issue), true);
        return { session, controlId, ticket };
    }
    const first = open('expires-first');
    t.mock.timers.tick(1);
    const live = open('still-live');
    assert.equal(registry.size, baseline + 4);
    for (let cycle = 0; cycle < 3; cycle++) {
        const next = open('retired-' + cycle);
        assert.equal(registry.size, baseline + 6);
        assert.equal(retire(next.session, 'delete').outcome, 'completed');
        assert.equal(registry.size, baseline + 4, 'retirement removes both registry entries');
        assert.equal(confirmAgentUnlock(next.ticket, next.session.id, user.id, issue), false);
    }
    t.mock.timers.setTime(first.session.expiresAt);
    assert.notEqual(resolve(first.session.id, first.controlId).status, 'active');
    assert.equal(registry.size, baseline + 2, 'observed expiry removes both registry entries');
    const beforeRetry = issued;
    assert.equal(confirmAgentUnlock(live.ticket, live.session.id, user.id, issue), true);
    assert.equal(confirmSharedAgentUnlock('shared', live.session.id, live.controlId, user.id, issue), true);
    assert.equal(issued, beforeRetry);
    assert.equal(retire(live.session, 'delete').outcome, 'completed');
    assert.equal(registry.size, baseline);
});
