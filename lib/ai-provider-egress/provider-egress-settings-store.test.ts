import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { after, test } from 'node:test';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'mediflow-provider-egress-settings-'));
const previous = process.env.MEDIFLOW_DATA_DIR;
const data = path.join(root, 'data');
fs.mkdirSync(data);
fs.writeFileSync(path.join(data, 'SYNTHETIC_ONLY'), 'Archivio sintetico per le impostazioni dei provider esterni\n');
process.env.MEDIFLOW_DATA_DIR = data;

const { openDbServer } = await import('../db-server.ts');
const { openVersionedSqliteDatabase } = await import('../sqlite-schema-open.ts');
const { bindSessionToArchive, currentArchiveGeneration } = await import('../security/archive-session-generation.ts');
const { createRecoverySnapshot, restoreRecoveryBackup } = await import('../recovery-backup-server.ts');
const { encryptRecoveryBackup, parseRecoveryKit } = await import('../recovery-backup.ts');
const { generateMasterKey } = await import('../security/security.ts');
const { createUnlockWrapping, createRecoveryWrapping, hashAccessVerifier } = await import('../security/unlock-credential.ts');
const { readProviderEgressSettings, readProviderEgressSettingsFrom, writeProviderEgressSettings, writeProviderEgressSettingsTo } = await import('./provider-egress-settings-store.ts');
const { applyProviderEgressSettingsChange, PROVIDER_EGRESS_SETTINGS_KEY, PROVIDER_EGRESS_SETTINGS_SCHEMA, serializeProviderEgressSettings } = await import('./provider-egress-settings.ts');

after(() => {
    if (db.open) db.close();
    if (previous === undefined) delete process.env.MEDIFLOW_DATA_DIR; else process.env.MEDIFLOW_DATA_DIR = previous;
    fs.rmSync(root, { recursive: true, force: true });
});

const ACTOR = '11111111-1111-4111-8111-111111111111';
const RECOVERY_ACCOUNT = 'amministratore-sintetico';
const session = { id: 'sessione-sintetica-provider', userId: ACTOR, role: 'admin', authChannel: 'web', expiresAt: Date.now() + 3_600_000 };
const actor = () => ({ request: new Request('http://127.0.0.1/api/settings/ai/provider-egress', { method: 'PUT' }), session: session as never });
const DECLARATION = { kind: 'declare' as const, legalBasis: 'Base giuridica sintetica', processorAgreement: 'Accordo sintetico',
    retention: 'Ritenzione sintetica', declaredAt: '2026-12-06T10:00:00.000Z' };
const db = openDbServer();
bindSessionToArchive(session, currentArchiveGeneration());
const storedValue = () => (db.prepare('SELECT value FROM settings WHERE key = ?').get(PROVIDER_EGRESS_SETTINGS_KEY) as { value: string } | undefined)?.value;
const setStored = (value: string) => db.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(PROVIDER_EGRESS_SETTINGS_KEY, value);
const settingsEvents = () => db.prepare("SELECT outcome FROM audit_events WHERE event_type = 'ai.provider_egress.settings_changed'").all() as { outcome: string }[];

async function enableBoth() {
    let settings = await readProviderEgressSettings();
    for (const provider of ['openai', 'anthropic'] as const) {
        settings = await writeProviderEgressSettings(settings.revision, { kind: 'function', functionId: 'dossier_step_entries', provider, enabled: true }, actor());
    }
    return writeProviderEgressSettings(settings.revision, DECLARATION, actor());
}
const OFF = { dossier_step_entries: { openai: false, anthropic: false } };

test('una riga scritta a mano nel database vale come spenta e senza dichiarazione, al massimo da riconfermare', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    assert.equal((await readProviderEgressSettings()).origin, 'default');
    const forged = { schema: PROVIDER_EGRESS_SETTINGS_SCHEMA, functions: { dossier_step_entries: { openai: true, anthropic: true } },
        controllerDeclaration: { legalBasis: 'Inventata', processorAgreement: 'Inventato', retention: 'Inventata', declaredAt: '2026-12-06T10:00:00.000Z' } };
    for (const [value, origin] of [
        [JSON.stringify(forged), 'to_reconfirm'],
        [JSON.stringify({ ...forged, attestation: { archiveGeneration: currentArchiveGeneration() } }), 'default'],
        [JSON.stringify({ ...forged, schema: 'mediflow.provider-egress-settings.v1' }), 'default'],
        ['{"non":"valido"}', 'default'],
    ] as const) {
        setStored(value);
        const read = await readProviderEgressSettings();
        assert.equal(read.origin, origin, value);
        assert.deepEqual(read.functions, OFF);
        assert.equal(read.controllerDeclaration, null);
    }
});

test('la rotta dedicata scrive impostazioni autentiche, con un evento di audit nella stessa transazione', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    const before = settingsEvents().length;
    const written = await enableBoth();
    assert.equal(written.origin, 'confirmed');
    const read = await readProviderEgressSettings();
    assert.equal(read.origin, 'confirmed');
    assert.deepEqual(read.functions, { dossier_step_entries: { openai: true, anthropic: true } });
    assert.equal(read.controllerDeclaration?.legalBasis, DECLARATION.legalBasis);
    assert.equal(settingsEvents().length, before + 3);
});

test('dopo una scrittura negata o un invio registrato le impostazioni restano confermate; un valore più vecchio o ritoccato va riconfermato', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    const enabled = await enableBoth();
    const enabledValue = storedValue()!;
    await assert.rejects(writeProviderEgressSettings(`sha256_${'0'.repeat(64)}`, { kind: 'withdraw_declaration' }, actor()), /revision_conflict/u);
    for (const [type, outcome] of [['ai.provider_egress.settings_changed', 'denied'], ['ai.provider_egress.executed', 'success']]) {
        db.prepare(`INSERT INTO audit_events(event_id, event_type, occurred_at, outcome, actor_type, actor_ref, subject_type, source_surface, redacted_metadata)
            VALUES (?, ?, 1783000000, ?, 'user', ?, 'settings', 'web', ?)`).run(randomUUID(), type, outcome, ACTOR, JSON.stringify({ flags: ['dossier_step_entries', 'provider_openai'], reasonCode: 'revision_conflict' }));
    }
    assert.equal((await readProviderEgressSettings()).origin, 'confirmed');

    const withdrawn = await writeProviderEgressSettings(enabled.revision, { kind: 'withdraw_declaration' }, actor());
    assert.equal(withdrawn.controllerDeclaration, null);
    const withdrawnValue = storedValue()!;
    setStored(enabledValue);
    assert.equal((await readProviderEgressSettings()).origin, 'to_reconfirm');

    const current = JSON.parse(withdrawnValue);
    current.functions.dossier_step_entries.anthropic = false;
    current.controllerDeclaration = { legalBasis: 'Ritoccata', processorAgreement: 'Ritoccato', retention: 'Ritoccata', declaredAt: '2026-12-06T10:00:00.000Z' };
    setStored(JSON.stringify(current));
    assert.equal((await readProviderEgressSettings()).origin, 'to_reconfirm');
});

test('si riconferma solo il contenuto che la pagina ha mostrato, e solo se c’è qualcosa da riconfermare', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    const off = await readProviderEgressSettings();
    await assert.rejects(writeProviderEgressSettings(off.revision, { kind: 'reconfirm', revision: off.revision }, actor()), /revision_conflict/u);
    const enabled = await enableBoth();
    const shown = storedValue()!;
    const changed = JSON.parse(shown);
    changed.functions.dossier_step_entries.openai = false;
    setStored(JSON.stringify(changed));
    const remembered = await readProviderEgressSettings();
    assert.equal(remembered.origin, 'to_reconfirm');
    const events = settingsEvents().length;
    await assert.rejects(writeProviderEgressSettings(remembered.revision, { kind: 'reconfirm', revision: enabled.revision }, actor()), /revision_conflict/u);
    assert.equal(settingsEvents().length, events);
    assert.deepEqual((await readProviderEgressSettings()).functions, OFF);
    const confirmed = await writeProviderEgressSettings(remembered.revision, { kind: 'reconfirm', revision: remembered.pending!.revision }, actor());
    assert.deepEqual(confirmed.functions, { dossier_step_entries: { openai: false, anthropic: true } });
    assert.equal((await readProviderEgressSettings()).origin, 'confirmed');
    assert.equal(settingsEvents().length, events + 1);
});

test('una scrittura con una revisione vecchia non cambia nulla', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    const start = await readProviderEgressSettings();
    const first = await writeProviderEgressSettings(start.revision, { kind: 'function', functionId: 'dossier_step_entries', provider: 'openai', enabled: true }, actor());
    const events = settingsEvents().length;
    await assert.rejects(writeProviderEgressSettings(start.revision, { kind: 'function', functionId: 'dossier_step_entries', provider: 'anthropic', enabled: true }, actor()),
        /revision_conflict/u);
    const read = await readProviderEgressSettings();
    assert.equal(read.revision, first.revision);
    assert.deepEqual(read.functions, { dossier_step_entries: { openai: true, anthropic: false } });
    assert.equal(settingsEvents().length, events);
});

test('dopo il ripristino di un backup le impostazioni sono da riconfermare e valgono come spente e senza dichiarazione', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    await enableBoth();
    assert.equal(readProviderEgressSettingsFrom(db).origin, 'confirmed');
    const key = await generateMasterKey();
    const wrapping = await createUnlockWrapping(key, 'passphrase sintetica di recupero');
    const recovery = await createRecoveryWrapping(key);
    const kit = parseRecoveryKit(JSON.stringify({ schemaVersion: 'mediflow.recovery-kit.v1', username: RECOVERY_ACCOUNT,
        wrappedMasterKey: recovery.wrappedMasterKey, salt: recovery.salt }));
    db.prepare(`INSERT INTO users(id, username, role, password_hash, encrypted_master_key, salt, unlock_verifier_hash,
        recovery_wrapped_master_key, recovery_salt, recovery_verifier_hash) VALUES (?, ?, 'admin', 'synthetic-confirmation-hash', ?, ?, ?, ?, ?, ?)`)
        .run(ACTOR, kit.username, wrapping.encryptedMasterKey, wrapping.salt, await hashAccessVerifier(wrapping.verifier),
            recovery.wrappedMasterKey, recovery.salt, await hashAccessVerifier(recovery.verifier));
    const resident = await crypto.subtle.importKey('raw', await crypto.subtle.exportKey('raw', key), 'AES-GCM', false, ['encrypt', 'decrypt']);
    const artifact = await encryptRecoveryBackup(createRecoverySnapshot(db, ACTOR), resident);
    const target = path.join(root, 'ripristino');
    fs.mkdirSync(target);
    const destination = path.join(target, 'medical.db');
    await restoreRecoveryBackup({ artifact, kit, recoveryKey: recovery.recoveryKey, destination });
    const restored = openVersionedSqliteDatabase(destination);
    try {
        assert.ok(restored.prepare('SELECT value FROM settings WHERE key = ?').get(PROVIDER_EGRESS_SETTINGS_KEY), 'il backup riporta la riga');
        const read = readProviderEgressSettingsFrom(restored);
        assert.equal(read.origin, 'to_reconfirm');
        assert.deepEqual(read.functions, OFF);
        assert.equal(read.controllerDeclaration, null);
    } finally { restored.close(); }
});

test('l’impronta affermata si registra solo dopo il commit: dopo una scrittura fallita la stessa riga scritta a mano va riconfermata', async () => {
    db.prepare('DELETE FROM settings WHERE key = ?').run(PROVIDER_EGRESS_SETTINGS_KEY);
    const before = await readProviderEgressSettings();
    const change = { ...DECLARATION, legalBasis: `Base giuridica unica ${randomUUID()}` };
    const expected = applyProviderEgressSettingsChange(before, change);
    const events = settingsEvents().length;
    assert.throws(() => writeProviderEgressSettingsTo(db, Object.freeze({}) as never, before.revision, change, actor()));
    assert.equal(storedValue(), undefined);
    assert.equal(settingsEvents().length, events);
    setStored(serializeProviderEgressSettings(expected));
    const read = await readProviderEgressSettings();
    assert.equal(read.pending?.revision, expected.revision);
    assert.deepEqual([read.origin, read.controllerDeclaration], ['to_reconfirm', null]);
});
