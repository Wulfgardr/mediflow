import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceListTag } from './workspace-list-response';

test('a different application revision, route, scope or body cannot validate an identical list', () => {
    const revision = { revision: 'r1', fingerprint: 'build', sourceFingerprint: 'source' };
    const scope = { sessionId: 'session', generation: 'archive', selected: null, ambulatory: 'default', revision };
    const url = new URL('http://localhost/api/entries?limit=50');
    const tag = workspaceListTag(url, '[]', scope);
    assert.equal(workspaceListTag(url, '[]', scope), tag);
    for (const key of Object.keys(revision)) {
        assert.notEqual(workspaceListTag(url, '[]', { ...scope, revision: { ...revision, [key]: 'next' } }), tag);
    }
    assert.notEqual(workspaceListTag(url, '[]', { ...scope, sessionId: 'other' }), tag);
    assert.notEqual(workspaceListTag(url, '[]', { ...scope, generation: 'other' }), tag);
    assert.notEqual(workspaceListTag(url, '[]', { ...scope, selected: 'other' }), tag);
    assert.notEqual(workspaceListTag(url, '[]', { ...scope, ambulatory: 'other' }), tag);
    assert.notEqual(workspaceListTag(new URL('/api/checkups?limit=50', url), '[]', scope), tag);
    assert.notEqual(workspaceListTag(new URL('/api/entries?limit=5', url), '[]', scope), tag);
    assert.notEqual(workspaceListTag(url, '[{}]', scope), tag);
});
