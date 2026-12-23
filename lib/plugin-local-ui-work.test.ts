import assert from 'node:assert/strict';
import test from 'node:test';
import { createLocalUiWork, readLocalUiWorkScope } from './plugin-local-ui-work.ts';

const first = { request: '00000000-0000-0000-0000-000000000001', link: 'initial' };
const second = { request: '00000000-0000-0000-0000-000000000002', link: '00000000-0000-0000-0000-000000000003' };

test('parses valid scopes and tracks revoked links independently', () => {
    const work = createLocalUiWork();
    assert.deepEqual(Object.keys(work).sort(), ['isRevoked', 'revoke']);
    assert.deepEqual(readLocalUiWorkScope(`${first.request}/${first.link}`), first);
    assert.equal(readLocalUiWorkScope(`${first.request}/wrong-link`), null);
    assert.equal(work.isRevoked(first), false);
    assert.equal(work.isRevoked(second), false);
    work.revoke(first.link);
    assert.equal(work.isRevoked(first), true);
    assert.equal(work.isRevoked(second), false);
    work.revoke(second.link);
    assert.equal(work.isRevoked(second), true);
});
