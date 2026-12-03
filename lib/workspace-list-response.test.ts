import assert from 'node:assert/strict';
import test from 'node:test';
import { workspaceListTag } from './workspace-list-response';

test('a different application revision, route or query cannot validate an identical list', () => {
    const revision = { revision: 'r1', fingerprint: 'build', sourceFingerprint: 'source' };
    const scope = { sessionId: 'session', generation: 'archive', selected: null, ambulatory: 'default',
        changes: { local: 4, external: 2 }, revision };
    const url = new URL('http://localhost/api/entries?limit=50');
    const tag = workspaceListTag(url, '[]', scope);
    assert.equal(workspaceListTag(url, '[]', scope), tag);
    for (const key of Object.keys(revision)) {
        assert.notEqual(workspaceListTag(url, '[]', { ...scope, revision: { ...revision, [key]: 'next' } }), tag);
    }
    assert.notEqual(workspaceListTag(new URL('/api/checkups?limit=50', url), '[]', scope), tag);
    assert.notEqual(workspaceListTag(new URL('/api/entries?limit=5', url), '[]', scope), tag);
    assert.notEqual(workspaceListTag(url, '[{}]', scope), tag);
});
