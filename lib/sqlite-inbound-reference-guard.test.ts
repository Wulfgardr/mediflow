import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import Database from 'better-sqlite3';
import { initializeSqliteSchema } from './sqlite-schema';
import { openVersionedSqliteDatabase } from './sqlite-schema-open';
import { classifyAuthHealthError } from './security/auth-health-classifier';

const actor = 'synthetic-inbound-doctor';
const rebuilds = {
    attachments: {
        key: 'id', row: 'synthetic-attachment',
        prepare(db: Database.Database) {
            db.exec(`DROP TABLE attachments; CREATE TABLE attachments (
                id TEXT PRIMARY KEY NOT NULL, patient_id TEXT NOT NULL, name TEXT NOT NULL,
                type TEXT NOT NULL, size INTEGER NOT NULL, path TEXT NOT NULL, data TEXT,
                created_at INTEGER DEFAULT (unixepoch()), summary_snapshot TEXT,
                parse_evidence_artifact_snapshot TEXT, ocr_queue_state TEXT,
                ocr_queue_reason TEXT, ocr_queue_updated_at INTEGER,
                ocr_replay_artifact_snapshot TEXT,
                FOREIGN KEY (patient_id) REFERENCES patients(id) ON UPDATE NO ACTION ON DELETE NO ACTION
            ); CREATE INDEX attachments_patient_idx ON attachments(patient_id);`);
            db.prepare("INSERT INTO patients(id,first_name,last_name,tax_code) VALUES ('synthetic-patient','Persona','Sintetica','SYN-INBOUND')").run();
            db.prepare("INSERT INTO attachments(id,patient_id,name,type,size,path) VALUES ('synthetic-attachment','synthetic-patient','Allegato sintetico','text/plain',1,'sintetico.txt')").run();
        },
    },
    physician_review_attestations: {
        key: 'actor_ref', row: actor,
        prepare(db: Database.Database) {
            const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='physician_review_attestations'").pluck().get() as string;
            db.exec('DROP TABLE physician_review_attestations');
            db.exec(ddl.replace("status IN ('inactive', 'active', 'revoked')", "status IN ('inactive', 'revoked')")
                .replace("(status IN ('inactive', 'active') AND revoked_at IS NULL)", "(status = 'inactive' AND revoked_at IS NULL)"));
            db.prepare(`INSERT INTO physician_review_attestations(actor_ref,schema_version,capability,status,attestation_version,policy_version)
                VALUES (?,'mediflow.physician-review-attestation.v1','physician_terminal_review','inactive',1,'physician_terminal_review.v1')`).run(actor);
        },
    },
    agent_mandates: {
        key: 'id', row: 'synthetic-mandate',
        prepare(db: Database.Database) {
            const ddl = db.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='agent_mandates'").pluck().get() as string;
            db.exec('DROP TABLE agent_mandates');
            db.exec(ddl.replace('created_at + 86400000', 'created_at + 43200000'));
            const generation = db.prepare('SELECT generation FROM archive_generation WHERE id=1').pluck().get() as string;
            db.prepare(`INSERT INTO agent_mandates(id,actor_ref,archive_generation,operations,provider,allows_clinical_egress,public_key,wrapped_private_key,created_at,expires_at)
                VALUES ('synthetic-mandate',?,?,?,'openai',0,?,?,1900000000000,1900043200000)`)
                .run(actor, generation, JSON.stringify(['visita.apri']), 'B' + 'A'.repeat(86) + '=', 'ENC:' + 'A'.repeat(16) + ':' + 'A'.repeat(32));
        },
    },
} as const;

function archive(table: keyof typeof rebuilds, linked: boolean) {
    const directory = mkdtempSync(join(tmpdir(), 'mediflow-inbound-reference-'));
    const file = join(directory, 'medical.db');
    const db = new Database(file);
    initializeSqliteSchema(db);
    db.pragma('foreign_keys = OFF');
    db.prepare('INSERT INTO users(id,username,role,password_hash,encrypted_master_key,salt) VALUES (?,?,?,?,?,?)')
        .run(actor, actor, 'admin', 'synthetic-hash', 'synthetic-wrapped', 'synthetic-salt');
    rebuilds[table].prepare(db);
    if (linked) {
        db.exec(`CREATE TABLE synthetic_links (target TEXT REFERENCES ${table}(${rebuilds[table].key}) ON DELETE CASCADE, caption TEXT)`);
        db.prepare("INSERT INTO synthetic_links VALUES (?, 'relazione sintetica')").run(rebuilds[table].row);
    }
    db.pragma('foreign_keys = ON');
    assert.deepEqual(db.pragma('foreign_key_check'), []);
    db.pragma('user_version = 17');
    db.close();
    return { directory, file };
}
const read = (file: string, table: string, key: string) => {
    const db = new Database(file, { readonly: true });
    try {
        return { version: db.pragma('user_version', { simple: true }), rows: db.prepare(`SELECT ${key} FROM ${table}`).pluck().all(),
            links: db.prepare("SELECT 1 FROM sqlite_schema WHERE name='synthetic_links'").get() ? db.prepare('SELECT target, caption FROM synthetic_links').all() : null };
    } finally { db.close(); }
};

for (const table of Object.keys(rebuilds) as (keyof typeof rebuilds)[]) {
    test(`${table} rebuild refuses a foreign table that references it and leaves the archive intact`, () => {
        const { directory, file } = archive(table, true);
        try {
            const before = read(file, table, rebuilds[table].key);
            assert.deepEqual(before.links, [{ target: rebuilds[table].row, caption: 'relazione sintetica' }]);
            let refused: unknown;
            try { openVersionedSqliteDatabase(file).close(); } catch (error) { refused = error; }
            const after = read(file, table, rebuilds[table].key);
            assert.deepEqual(after, before);
            assert.equal((refused as { code?: string } | undefined)?.code, 'SQLITE_FOREIGN_INBOUND_REFERENCE');
            assert.match((refused as Error).message, /synthetic_links/);
            const shown = classifyAuthHealthError(refused);
            assert.equal(shown.code, 'AUTH_CHECK_FAILED');
            assert.match(shown.message, /synthetic_links/);
            assert.deepEqual(readdirSync(directory).filter(name => name.includes('.schema-original-')), []);
        } finally { rmSync(directory, { recursive: true, force: true }); }
    });
    test(`${table} rebuild of an archive used only by MediFlow still upgrades`, () => {
        const { directory, file } = archive(table, false);
        try {
            openVersionedSqliteDatabase(file).close();
            const after = read(file, table, rebuilds[table].key);
            assert.notEqual(after.version, 17);
            assert.deepEqual(after.rows, [rebuilds[table].row]);
        } finally { rmSync(directory, { recursive: true, force: true }); }
    });
}
