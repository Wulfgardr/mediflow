import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import type { ServerSession } from './security/server-auth';

const dataDir = mkdtempSync(join(process.env.MEDIFLOW_DATA_DIR!, 'workspace-list-'));
process.env.MEDIFLOW_DATA_DIR = dataDir;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const { workspaceListResponse } = await import('./workspace-list-response.ts');
const { dbServer, openDbServer } = await import('./db-server.ts');
const { currentArchiveGeneration } = await import('./security/archive-session-generation.ts');
test.after(() => { openDbServer().close(); rmSync(dataDir, { recursive: true, force: true }); });

test('an unchanged archive answers 304 without reading rows, and every fence still runs first', () => {
    const generation = currentArchiveGeneration();
    const session = (id: string, overrides: Partial<ServerSession> = {}): ServerSession => ({ id, userId: 'synthetic-user',
        username: id, role: 'admin', authChannel: 'native', createdAt: Date.now(), archiveGeneration: generation,
        expiresAt: Date.now() + 60_000, ...overrides });
    let reads = 0;
    const rows = () => { reads++; return [{ id: 'row' }]; };
    const list = (owner: ServerSession, tag?: string | null, path = '/api/patients') => workspaceListResponse(
        new Request('http://localhost' + path, { headers: tag ? { 'If-None-Match': tag } : {} }), owner, dbServer, 'ambulatory', rows);
    const owner = session('native:first');
    const first = list(owner);
    assert.equal(first.status, 200);
    const tag = first.headers.get('ETag');
    assert.ok(tag);
    assert.equal(reads, 1);
    for (let n = 0; n < 3; n++) {
        const hit = list(owner, tag);
        assert.equal(hit.status, 304);
        assert.equal(hit.headers.get('ETag'), tag);
    }
    assert.equal(reads, 1);
    assert.equal(list(session('native:first', { expiresAt: Date.now() - 1 }), tag).status, 401);
    assert.equal(list(session('native:first', { archiveGeneration: 'another-archive' }), tag).status, 401);
    assert.equal(list(session('native:second'), tag).status, 200);
    assert.equal(list(owner, tag, '/api/patients?metadata=true').status, 200);
    assert.equal(reads, 3);
    openDbServer().prepare("INSERT INTO ambulatories(id,name,type) VALUES ('changed','Sede sintetica','live')").run();
    const changed = list(owner, tag);
    assert.equal(reads, 4);
    assert.equal(changed.status, 200);
    assert.notEqual(changed.headers.get('ETag'), tag);
    assert.equal(list(owner, changed.headers.get('ETag')).status, 304);
    assert.equal(reads, 4);
});
