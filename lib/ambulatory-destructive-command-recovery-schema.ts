import Database from 'better-sqlite3';
import { createHash } from 'node:crypto';
import { initializeSqliteSchema } from './sqlite-schema';
import { schemaSnapshot, schemaDifferences } from './sqlite-schema-shape';

const PREDECESSORS = new Map([
    [19, '79609a6c873d256d8455d45135f0ad1092e34a1a7ad7412c29747bdbc1cc34c2'],
    [18, '4f6974c0a2eeab4a33c64291986da3abb9e6a30e6a8ddf49133cd59c4c7cb0aa'],
    [17, 'b4725fc2c4d77c909947d8da241b94d6d5480ccc64dc274e8eaba0897f7ceece'],
    [16, 'ea327353130d278b5b335db78345238d6f46a46049f6009efd76686b364153bb'],
    [15, 'bec9309e8ae86ea150f291ec74cb58bcbb5e55ed49bab11e5fd67d7665a135cc'],
    [14, 'c05471c3d46b79eaf06e6ffbf92596e0398cd489a35a01dc1337949c4522fe60'],
    [3, 'f7a926813c169edfd7c75ce5e6a1d1b9f5b1e9201c7a20456dc557b943bbaac5'],
    [4, 'a998dad7b46c831f283032144f43cd690f68e962b199256ecd68c11736f867ed'],
    [5, '33ce371c41f4cb51033af18ef9a0f06bf8c81a248bca29f18b21d3db9f24ea46'],
    [6, '4becef1521ec507b3da31047e01ab3e25562197c8a518472bb4cdef93ed3867b'],
    [9, '85259ea3bdcbdfa286a0d8a206a04bfc5621c106a604488c0e17d8c7c37d3ba1'],
    [10, '459c212cd2d9a65e4df72df63923c64551ec530c3efe07459235af8b362d6452'],
    [13, 'd7f4022529da290e4aa2128fba5b8a6dee38f3fdc662fa1b36ce735b16eb6789'],
    [12, '0839efe53ea413c80beeff2653fe1b61e29b18e889e78c30d7bc226ab31a67c1'],
    [11, '0702a61e6f2a1feaca7df3350ec6597dcd5213c48339fdce723cf4531e33e8ee'],
]);
/* Every predecessor still carries the durable review and headless SOAP tables,
 * removed from the canonical schema in version 11: their exact historical DDL. */
export const RETIRED_FEATURE_TABLES_SQL: readonly string[] = [
    "CREATE TABLE durable_review_records (\n            id TEXT PRIMARY KEY NOT NULL, patient_ref TEXT NOT NULL, review_id TEXT NOT NULL UNIQUE, review_revision INTEGER NOT NULL,\n            receipt_ref TEXT NOT NULL, provenance_ref TEXT NOT NULL, receipt_binding TEXT NOT NULL, provenance_binding TEXT NOT NULL,\n            presentation_version TEXT NOT NULL, sealed_ciphertext TEXT NOT NULL, sealed_digest TEXT NOT NULL,\n            created_at INTEGER DEFAULT (unixepoch())\n        )",
    "CREATE TABLE durable_review_operations (\n            id TEXT PRIMARY KEY NOT NULL, review_id TEXT NOT NULL, idempotency_key TEXT NOT NULL,\n            operation TEXT NOT NULL, expected_review_revision INTEGER NOT NULL, operation_digest TEXT NOT NULL,\n            record_snapshot TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch())\n        )",
    "CREATE TABLE durable_review_patient_links (\n        review_id TEXT PRIMARY KEY NOT NULL REFERENCES durable_review_records(review_id),\n        patient_id TEXT NOT NULL REFERENCES patients(id),\n        created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n        CONSTRAINT durable_review_patient_links_timestamp_check CHECK (typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000 AND typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 8640000000000)\n    )",
    "CREATE TABLE durable_review_command_states (\n            review_id TEXT PRIMARY KEY NOT NULL, review_state TEXT NOT NULL, revision INTEGER NOT NULL, action TEXT NOT NULL,\n            created_at INTEGER DEFAULT (unixepoch())\n        )",
    "CREATE TABLE durable_review_command_operations (\n            id TEXT PRIMARY KEY NOT NULL, review_id TEXT NOT NULL, idempotency_key TEXT NOT NULL, command_digest TEXT NOT NULL,\n            result_snapshot TEXT NOT NULL, audit_event_id TEXT NOT NULL, created_at INTEGER DEFAULT (unixepoch())\n        )",
    "CREATE TABLE headless_soap_active_role_attestations (\n        attestation_ref TEXT PRIMARY KEY NOT NULL CHECK (length(attestation_ref) BETWEEN 1 AND 256 AND trim(attestation_ref) = attestation_ref),\n        actor_ref TEXT NOT NULL UNIQUE REFERENCES users(id) ON DELETE RESTRICT CHECK (length(actor_ref) BETWEEN 1 AND 256 AND trim(actor_ref) = actor_ref),\n        schema_version TEXT NOT NULL CHECK (schema_version = 'mediflow.headless-soap-active-role-attestation.v1'), role TEXT NOT NULL CHECK (role = 'physician'),\n        operation_id TEXT NOT NULL CHECK (operation_id = 'mediflow.clinical_diary.append_soap.v1'), policy_version TEXT NOT NULL CHECK (policy_version = 'clinician_confirmed_single_use.v1'),\n        status TEXT NOT NULL CHECK (status IN ('inactive', 'active', 'revoked')), attestation_version INTEGER NOT NULL CHECK (attestation_version = 1),\n        issuer_ref TEXT, expires_at INTEGER, activated_at INTEGER,\n        revocation_generation INTEGER NOT NULL DEFAULT 0 CHECK (typeof(revocation_generation) = 'integer' AND revocation_generation BETWEEN 0 AND 9007199254740991),\n        revoked_at INTEGER, created_at INTEGER NOT NULL DEFAULT (unixepoch()), updated_at INTEGER NOT NULL DEFAULT (unixepoch()),\n        CONSTRAINT headless_soap_active_role_attestations_lifecycle_check CHECK (\n            (status = 'inactive' AND issuer_ref IS NULL AND expires_at IS NULL AND activated_at IS NULL AND revoked_at IS NULL AND revocation_generation = 0)\n            OR (status = 'active' AND issuer_ref IS NOT NULL AND length(issuer_ref) BETWEEN 1 AND 256 AND trim(issuer_ref) = issuer_ref AND expires_at IS NOT NULL AND activated_at IS NOT NULL AND revoked_at IS NULL AND revocation_generation = 0)\n            OR (status = 'revoked' AND revoked_at IS NOT NULL AND revocation_generation BETWEEN 1 AND 9007199254740991\n                AND ((issuer_ref IS NULL AND expires_at IS NULL AND activated_at IS NULL)\n                    OR (issuer_ref IS NOT NULL AND length(issuer_ref) BETWEEN 1 AND 256 AND trim(issuer_ref) = issuer_ref AND expires_at IS NOT NULL AND activated_at IS NOT NULL)))\n        ),\n        CONSTRAINT headless_soap_active_role_attestations_timestamp_check CHECK (\n            typeof(created_at) = 'integer' AND created_at BETWEEN 0 AND 8640000000000 AND typeof(updated_at) = 'integer' AND updated_at BETWEEN created_at AND 8640000000000\n            AND (expires_at IS NULL OR (typeof(expires_at) = 'integer' AND expires_at BETWEEN created_at AND 8640000000000))\n            AND (activated_at IS NULL OR (typeof(activated_at) = 'integer' AND activated_at BETWEEN created_at AND 8640000000000 AND (expires_at IS NULL OR activated_at <= expires_at)))\n            AND (revoked_at IS NULL OR (typeof(revoked_at) = 'integer' AND revoked_at BETWEEN created_at AND 8640000000000 AND (activated_at IS NULL OR revoked_at >= activated_at)))\n        )\n    )",
    "CREATE TABLE headless_soap_entry_commits (\n        idempotency_key TEXT PRIMARY KEY NOT NULL,\n        approval_ref TEXT NOT NULL,\n        authorization_proof_digest TEXT NOT NULL,\n        command_id TEXT NOT NULL,\n        entry_id TEXT NOT NULL REFERENCES entries(id) ON DELETE CASCADE,\n        audit_event_id TEXT NOT NULL REFERENCES audit_events(event_id) ON DELETE RESTRICT,\n        receipt_ref TEXT NOT NULL,\n        binding_snapshot TEXT NOT NULL,\n        binding_digest TEXT NOT NULL,\n        entry_digest TEXT NOT NULL,\n        audit_snapshot TEXT NOT NULL,\n        audit_digest TEXT NOT NULL,\n        receipt_snapshot TEXT NOT NULL,\n        receipt_digest TEXT NOT NULL,\n        committed_at INTEGER NOT NULL\n    )",
    "CREATE UNIQUE INDEX durable_review_command_operations_review_key_unique ON durable_review_command_operations(review_id, idempotency_key)",
    "CREATE UNIQUE INDEX durable_review_operations_review_key_unique ON durable_review_operations(review_id, idempotency_key)",
    "CREATE UNIQUE INDEX headless_soap_entry_commits_audit_event_id_unique ON headless_soap_entry_commits (audit_event_id)",
    "CREATE UNIQUE INDEX headless_soap_entry_commits_command_id_unique ON headless_soap_entry_commits (command_id)",
    "CREATE UNIQUE INDEX headless_soap_entry_commits_entry_id_unique ON headless_soap_entry_commits (entry_id)",
    "CREATE UNIQUE INDEX headless_soap_entry_commits_receipt_ref_unique ON headless_soap_entry_commits (receipt_ref)"
];
export function isRecoveryPredecessorVersion(version: number): boolean {
    return PREDECESSORS.has(version);
}

function restoreLegacyTherapyShape(db: Database.Database): void {
    if (!db.memory) throw new Error("Expected in-memory schema");
    db.exec('ALTER TABLE therapies DROP COLUMN reported_on; ALTER TABLE therapies DROP COLUMN report_source');
    const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='therapies'").pluck().get());
    const indices = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='therapies' AND type='index' AND sql IS NOT NULL").pluck().all();
    db.exec(ddl.replace('CREATE TABLE therapies', 'CREATE TABLE old_therapies').replace('start_date INTEGER', 'start_date INTEGER NOT NULL'));
    db.exec('INSERT INTO old_therapies SELECT * FROM therapies; DROP TABLE therapies; ALTER TABLE old_therapies RENAME TO therapies');
    for (const sql of indices) db.exec(String(sql));
}

export function assertAmbulatoryCommandPredecessorRecoverySchema(probe: Database.Database): void {
    const version = Number(probe.pragma('user_version', { simple: true }));
    const fingerprint = PREDECESSORS.get(version);
    if (!fingerprint) throw new Error('Unsupported ambulatory command recovery predecessor');
    const canonical = new Database(':memory:');
    try {
        initializeSqliteSchema(canonical);
        restoreLegacyTherapyShape(canonical);
        if (version < 19) {
            canonical.exec('ALTER TABLE patients DROP COLUMN exemption_details');
            for (const table of ['entries', 'therapies', 'prosthetic_prescriptions']) {
                canonical.exec(`ALTER TABLE ${table} DROP COLUMN source_entry_id`);
            }
        }
        if (version >= 13 && version < 18) {
            canonical.pragma('foreign_keys = OFF');
            const mandateDdl = (canonical.prepare("SELECT sql FROM sqlite_schema WHERE type='table' AND name='agent_mandates'").get() as { sql: string }).sql;
            canonical.exec('DROP TABLE agent_mandates');
            canonical.exec(mandateDdl.replace('created_at + 86400000', 'created_at + 43200000'));
            canonical.pragma('foreign_keys = ON');
        }
        if (version < 17) canonical.exec('DROP TABLE entry_revisions');
        if (version < 16) canonical.exec('DROP TABLE agent_unlock_grants; DROP TABLE agent_registrations');
        if (version < 15) canonical.exec('DROP TABLE agent_cassettes');
        if (version < 14) canonical.exec('DROP TABLE agent_clients; DROP TABLE agent_pairing_requests');
        if (version < 13) canonical.exec('DROP TABLE agent_mandates');
        if (version < 12) for (const column of ['proposer_ref', 'mandate_ref', 'model_provider']) canonical.exec(`ALTER TABLE audit_events DROP COLUMN ${column}`);
        if (version < 11) for (const sql of RETIRED_FEATURE_TABLES_SQL) canonical.exec(sql);
        if (version < 9) {
            canonical.exec('DROP TABLE portable_import_origins');
            for (const column of ['identifier_type', 'identifier_history', 'birth_date_precision', 'birth_year', 'allergies']) canonical.exec(`ALTER TABLE patients DROP COLUMN ${column}`);
        }
        if (version < 10) canonical.exec('ALTER TABLE entries DROP COLUMN recorded_by');
        if (version < 6) canonical.exec('DROP TABLE ambulatory_destructive_commands');
        if (version <= 4) canonical.exec('DROP TABLE therapy_status_commands');
        // Version 3 is the published 0.9.0: no personal prosthetics catalog sources yet.
        if (version === 3) canonical.exec(`DROP TABLE prosthetics_catalog_documents; DROP TABLE prosthetics_catalog_sources;
            ALTER TABLE prosthetics_catalog_entries DROP COLUMN source_id; ALTER TABLE prosthetic_prescriptions DROP COLUMN catalog_snapshot`);
        const expected = schemaSnapshot(canonical);
        if (createHash('sha256').update(JSON.stringify(expected)).digest('hex') !== fingerprint)
            throw new Error('Immutable recovery predecessor contract drift');
        const unexpected = probe.prepare("SELECT 1 FROM sqlite_schema WHERE type='view' OR (?<17 AND name='entry_revisions') OR (?<9 AND name='portable_import_origins') OR (?<6 AND name='ambulatory_destructive_commands') OR (?<=4 AND name='therapy_status_commands') OR (?=3 AND name GLOB 'prosthetics_catalog_[ds]*') LIMIT 1").get(version, version, version, version, version);
        if (unexpected || schemaDifferences(expected, schemaSnapshot(probe)).length > 0)
            throw new Error('Recovery predecessor schema incompatible');
    } finally { canonical.close(); }
}
