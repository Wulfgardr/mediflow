import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { ACCOUNT_RESET_JOURNAL_SUFFIX, resetAccountsDurably } from '@/lib/security/account-reset-journal';
import { generateMasterKey, encryptData } from '@/lib/security/security';
import { prepareLegacyRevisionProtection } from '@/lib/diary-revision-envelope';
import { sealPreviousDiaryText } from '@/lib/diary-revision-legacy-write';
import { READABILITY_WINDOW_MS } from '@/lib/security/account-reset-readability';
import { createUnlockWrapping } from '@/lib/security/unlock-credential';
import { openPatientDocumentFile, sealPatientDocumentFile } from '@/lib/security/attachment-file-envelope';
import { syntheticWebClientRequest } from '@/lib/security/loopback-ingress-test-fixture';

const directory = mkdtempSync(join(tmpdir(), 'mediflow-discard-test-'));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const load = createRequire(import.meta.url);
const auth = load('@/lib/security/server-auth') as typeof import('@/lib/security/server-auth');
const { issueSyntheticWebSession, retireSyntheticWebSession } = await import('@/lib/security/web-auth-lifecycle-owner-test-fixture');
const { openDbServer } = await import('@/lib/db-server');
const { verifyResetReadability } = await import('../../scripts/verify-reset-previous.ts');
const { POST } = await import('@/app/api/auth/reset/previous/route');
const db = openDbServer();

process.once('exit', () => rmSync(directory, { recursive: true, force: true }));

async function insertAdmin(key: CryptoKey) {
    const id = randomUUID();
    const credential = randomUUID();
    const wrapping = await createUnlockWrapping(key, credential);
    db.prepare(`INSERT INTO users (id, username, role, password_hash, encrypted_master_key, salt)
        VALUES (?, ?, 'admin', 'synthetic-hash', ?, ?)`).run(id, id, wrapping.encryptedMasterKey, wrapping.salt);
    return { user: { id, username: id, role: 'admin' }, credential };
}

function journalFiles(directory: string) {
    return readdirSync(directory).sort().map(file => [file, createHash('sha256').update(readFileSync(join(directory, file))).digest('hex')]);
}

function requestDiscard(id: string, generation: string, extra: Record<string, unknown> = {}) {
    return POST(syntheticWebClientRequest('http://127.0.0.1/api/auth/reset/previous', {
        method: 'POST', headers: { origin: 'http://127.0.0.1', 'sec-fetch-site': 'same-origin', 'content-type': 'application/json',
            'x-mediflow-archive-generation': generation }, body: JSON.stringify({ id, ...extra }),
    }));
}

for (const kind of ['note', 'attachment'] as const) {
    for (const reintroduced of [false, true]) {
        test(`discard keeps the archive with an unreadable ${kind} ${reintroduced ? 'reintroduced after' : 'retained across'} reset`, async t => {
            const previousKey = await generateMasterKey();
            const currentKey = await generateMasterKey();
            const id = randomUUID();
            db.prepare('INSERT INTO patients (id, first_name, last_name, tax_code) VALUES (?, ?, ?, ?)').run(id, 'Synthetic', 'Record', id);
            await insertAdmin(previousKey);
            const note = await encryptData('Synthetic note', previousKey);
            const pdf = await sealPatientDocumentFile(new Uint8Array([1, 2, 3]), previousKey);
            await assert.rejects(crypto.subtle.decrypt({ name: 'AES-GCM', iv: Buffer.from(note.iv, 'base64') }, currentKey, Buffer.from(note.data, 'base64')));
            await assert.rejects(openPatientDocumentFile(pdf.data, currentKey));
            const store = () => {
                if (kind === 'note') db.prepare('UPDATE patients SET notes = ? WHERE id = ?').run(`ENC:${note.iv}:${note.data}`, id);
                else db.prepare(`INSERT INTO attachments (id,patient_id,name,type,size,path,data,document_source_ref,document_revision,document_freshness_epoch)
                    VALUES (?, ?, 'synthetic', 'application/pdf', 3, 'synthetic', ?, ?, 1, 1)`).run(id, id, pdf.data, createHash('sha256').update(id).digest('hex'));
            };
            if (!reintroduced) store();
            const receipt = resetAccountsDurably(db);
            assert.equal(receipt.outcome, 'completed');
            if (reintroduced) store();
            const admin = await insertAdmin(currentKey);
            const session = issueSyntheticWebSession(admin.user, id);
            t.mock.method(auth, 'requireSession', async () => session);
            t.after(() => {
                retireSyntheticWebSession(session);
                db.prepare('DELETE FROM attachments WHERE patient_id = ?').run(id);
                db.prepare('DELETE FROM patients WHERE id = ?').run(id);
            });
            const journal = join(db.name + ACCOUNT_RESET_JOURNAL_SUFFIX, receipt.id);
            const before = journalFiles(journal);
            const changes = () => db.prepare('SELECT total_changes()').pluck().get();
            const beforeChanges = changes();
            await assert.rejects(verifyResetReadability(db.name, receipt.id, admin.user.username, admin.credential), /non apre tutti i dati cifrati/);
            const response = await requestDiscard(receipt.id, receipt.archiveGeneration!);
            assert.equal((await response.clone().json()).code, 'RESET_READABILITY_REQUIRED');
            assert.equal(response.status, 409);
            assert.equal(response.headers.get('cache-control'), 'no-store');
            assert.deepEqual(journalFiles(journal), before);
            assert.equal(changes(), beforeChanges);
        });
    }
}

test('readable current data require an authentic, current verification before the discard receipt is recorded', async t => {
    const oldKey = await generateMasterKey();
    await insertAdmin(oldKey);
    const receipt = resetAccountsDurably(db);
    const currentKey = await generateMasterKey();
    const admin = await insertAdmin(currentKey);
    const session = issueSyntheticWebSession(admin.user, randomUUID());
    t.mock.method(auth, 'requireSession', async () => session);
    t.after(() => retireSyntheticWebSession(session));
    const id = randomUUID();
    const note = await encryptData('Synthetic current note', currentKey);
    const file = await sealPatientDocumentFile(new Uint8Array([5, 6, 7]), currentKey);
    db.prepare('INSERT INTO patients (id, first_name, last_name, tax_code, notes) VALUES (?, ?, ?, ?, ?)').run(id, 'Synthetic', 'Record', id, `ENC:${note.iv}:${note.data}`);
    db.prepare(`INSERT INTO attachments (id,patient_id,name,type,size,path,data,document_source_ref,document_revision,document_freshness_epoch)
        VALUES (?, ?, 'synthetic', 'application/pdf', 3, 'synthetic', ?, ?, 1, 1)`).run(id, id, file.data, createHash('sha256').update(id).digest('hex'));
    const binding = { patientId: id, entryId: randomUUID(), version: 1 };
    const revision = await prepareLegacyRevisionProtection(binding, currentKey);
    const history = sealPreviousDiaryText(binding, { title: 'Synthetic', content: 'History' }, revision)!;
    db.prepare("INSERT INTO entries (id,patient_id,type,date,content) VALUES (?, ?, 'note', 1, '')").run(binding.entryId, id);
    const eventId = randomUUID();
    db.prepare('INSERT INTO entry_revisions (event_id,entry_id,version,title,content,corrected_at) VALUES (?, ?, 1, ?, ?, 1)')
        .run(eventId, binding.entryId, history.title, history.content);
    const journal = join(db.name + ACCOUNT_RESET_JOURNAL_SUFFIX, receipt.id);
    const previous = join(journal, 'previous.db'), proofFile = join(journal, 'readable.json');
    const discard = (extra?: Record<string, unknown>) => requestDiscard(receipt.id, receipt.archiveGeneration!, extra);
    assert.equal((await discard({ acceptUnreadableFields: true, readable: true })).status, 409);
    await assert.rejects(verifyResetReadability(db.name, receipt.id, admin.user.username, randomUUID()), /non riconosciuto/);
    assert.equal(existsSync(proofFile), false);
    await verifyResetReadability(db.name, receipt.id, admin.user.username, admin.credential);
    const proof = readFileSync(proofFile, 'utf8');
    writeFileSync(proofFile, JSON.stringify({ ...JSON.parse(proof), signature: Buffer.alloc(64).toString('base64') }));
    assert.equal((await discard()).status, 409);
    writeFileSync(proofFile, proof);
    const clock = t.mock.method(Date, 'now', () => JSON.parse(proof).verifiedAt + READABILITY_WINDOW_MS);
    try { assert.equal((await discard()).status, 409); } finally { clock.mock.restore(); }
    const changeRevision = db.prepare('UPDATE entry_revisions SET version = ? WHERE event_id = ?');
    changeRevision.run(2, eventId);
    assert.equal((await discard()).status, 409);
    await assert.rejects(verifyResetReadability(db.name, receipt.id, admin.user.username, admin.credential), /non apre tutti i dati cifrati/);
    changeRevision.run(1, eventId);
    const oldFile = await sealPatientDocumentFile(new Uint8Array([3, 5, 7]), oldKey);
    const update = db.prepare('UPDATE attachments SET data = ? WHERE id = ?');
    update.run(oldFile.data, id);
    assert.equal((await discard()).status, 409);
    assert.ok(existsSync(previous));
    assert.equal(existsSync(join(journal, 'discarded.json')), false);
    update.run(file.data, id);
    const response = await discard();
    assert.equal(response.status, 200);
    assert.equal((await response.json()).receipt.previousArchive.retained, false);
    assert.ok(JSON.parse(readFileSync(join(journal, 'discarded.json'), 'utf8')).discardedAt);
    assert.equal(existsSync(previous), false);
});
