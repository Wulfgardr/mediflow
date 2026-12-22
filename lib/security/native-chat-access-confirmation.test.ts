import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import bcrypt from 'bcryptjs';
import { eq } from 'drizzle-orm';

const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-chat-access-test-')));
process.env.MEDIFLOW_DATA_DIR = directory;
process.env.MEDIFLOW_E2E_DISABLE_LEGACY_COPY = '1';
const initial = new Database(path.join(directory, 'medical.db'));
const root = path.resolve(import.meta.dirname, '../..');
for (const file of fs.readdirSync(path.join(root, 'drizzle')).filter(n => n.endsWith('.sql')).sort()) {
    initial.exec(fs.readFileSync(path.join(root, 'drizzle', file), 'utf8').replace(/^-->\s+statement-breakpoint\s*$/gm, ''));
}
initial.close();
const nextBaseline = 'next/dist/server/node-environment-baseline.js';
await import(nextBaseline);
const { dbServer } = await import('../db-server.ts');
const { users } = await import('../schema.ts');
const sessions = await import('./server-session.ts');
const { bindSessionToArchive, currentArchiveGeneration } = await import('./archive-session-generation.ts');
const { confirmNativeChatAccessPin } = await import('./native-chat-access-confirmation.ts');
const { rotateSqliteArchiveGeneration } = await import('../archive-generation.ts');
const { verifyHostCredentials } = await import('./host-credential-verification.ts');
const { hashNetworkPairedClientToken } = await import('../network-pairing-model.ts');
const token = 'synthetic-chat-pair-token';
const pin = ['2', '4', '6', '8'].join('');
const user = { id: 'synthetic-chat-user', username: ['synthetic', 'chat', 'user'].join('-'), role: 'admin' };
dbServer.insert(users).values({ ...user, passwordHash: await bcrypt.hash(pin, 4),
    encryptedMasterKey: 'synthetic-locked-master-key', salt: 'synthetic-salt',
    unlockVerifierHash: 'a'.repeat(64), createdAt: new Date() }).run();

function session() {
    const value = sessions.createNativeServerSession(user, { clientId: 'synthetic-chat-client', clientPlatform: 'macos', tokenHash: hashNetworkPairedClientToken(token) });
    bindSessionToArchive(value, currentArchiveGeneration());
    return value as typeof value & { authChannel: 'native' };
}
test.after(() => { sessions.clearAllSessions(); dbServer.$client.close(); fs.rmSync(directory, { recursive: true, force: true }); });

test('PIN confirmation uses the existing native cell and returns no bearer or new session', async () => {
    const value = session();
    assert.equal(await confirmNativeChatAccessPin(value, pin), 'confirmed');
    assert.equal(sessions.getSession(value.id), value);
    assert.equal(await confirmNativeChatAccessPin({ ...value }, pin), 'denied');
    assert.equal(await confirmNativeChatAccessPin(sessions.createSession(user) as never, pin), 'denied');
    sessions.deleteSession(value.id);
    assert.equal(await confirmNativeChatAccessPin(value, pin), 'denied');
});

test('PIN lockout shares the persistent host attempt budget and cannot create or reopen a session', async () => {
    const value = session();
    for (let i = 0; i < 4; i++) assert.equal(await confirmNativeChatAccessPin(value, '0000'), 'denied');
    assert.equal(await confirmNativeChatAccessPin(value, '0000'), 'locked');
    assert.equal(await confirmNativeChatAccessPin(value, pin), 'locked');
    const direct = await verifyHostCredentials({ username: user.username, pin });
    assert.equal(direct.kind, 'denied');
    if (direct.kind === 'denied') assert.equal(direct.failureClass, 'locked');
    dbServer.update(users).set({ failedLoginAttempts: 0, firstFailedLoginAt: null, lockedUntil: null }).where(eq(users.id, user.id)).run();
    assert.equal(await confirmNativeChatAccessPin(value, pin), 'confirmed');
});

test('revocation during PIN comparison and archive replacement deny the late result', async () => {
    const value = session();
    const pending = confirmNativeChatAccessPin(value, pin);
    sessions.deleteSession(value.id);
    assert.equal(await pending, 'denied');
    const old = session();
    dbServer.$client.transaction(() => rotateSqliteArchiveGeneration(dbServer.$client))();
    assert.equal(await confirmNativeChatAccessPin(old, pin), 'denied');
});

test('the frame carries no credential and accepts only status protocol', () => {
    const html = fs.readFileSync(path.join(root, 'lib/chat-card/native-access.html'), 'utf8');
    assert.doesNotMatch(html, /fetch\(|updateModelContext|masterKey|Authorization|gestureProof|document\.cookie/u);
});
