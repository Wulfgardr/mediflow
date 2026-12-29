import assert from 'node:assert/strict';
import test from 'node:test';
import { ArchiveReplacedError } from './archive-generation';
import { entryWebAudit, entryWriteFailure } from './entry-web-write';

test('una scrittura del diario dopo il ripristino dell’archivio chiede di ricaricare', async () => {
    const response = entryWriteFailure('prova', new ArchiveReplacedError(), 'Create Failed');
    assert.equal(response.status, 409);
    assert.equal((await response.json()).code, 'ARCHIVE_REPLACED');
});

test('un errore imprevisto del diario non mostra il dettaglio', async () => {
    const response = entryWriteFailure('prova', new Error('dettaglio interno sintetico'), 'Create Failed');
    assert.equal(response.status, 500);
    assert.deepEqual(await response.json(), { error: 'Create Failed' });
});

test('l’audit di una scrittura del diario conserva richiesta e canale della sessione', () => {
    const request = new Request('http://127.0.0.1/api/entries', { method: 'POST', headers: { 'x-request-id': 'richiesta-sintetica' } });
    const session = { id: 'local-api', userId: 'persona-sintetica', username: crypto.randomUUID(), createdAt: 0, expiresAt: 0, role: 'admin', authChannel: 'system', archiveGeneration: 'archivio-sintetico' } as const;
    const audit = entryWebAudit(request, session);
    assert.equal(audit.requestId, 'richiesta-sintetica');
    assert.equal(audit.archiveGeneration, 'archivio-sintetico');
    assert.equal(audit.flags.length, 1);
    assert.match(audit.flags[0] ?? '', /^auth:.+/u);
});
