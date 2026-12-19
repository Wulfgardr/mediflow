import type Database from 'better-sqlite3';

export function removeVisitColumnsFromFixture(db: Database.Database, version = 18): void {
    db.exec('ALTER TABLE therapies DROP COLUMN reported_on; ALTER TABLE therapies DROP COLUMN report_source');
    const ddl = String(db.prepare("SELECT sql FROM sqlite_schema WHERE name='therapies'").pluck().get());
    const indices = db.prepare("SELECT sql FROM sqlite_schema WHERE tbl_name='therapies' AND type='index' AND sql IS NOT NULL").pluck().all();
    db.exec(ddl.replace('CREATE TABLE therapies', 'CREATE TABLE old_therapies').replace('start_date INTEGER', 'start_date INTEGER NOT NULL'));
    db.exec('INSERT INTO old_therapies SELECT * FROM therapies; DROP TABLE therapies; ALTER TABLE old_therapies RENAME TO therapies');
    for (const sql of indices) db.exec(String(sql));
    if (version >= 19) return;
    db.exec('ALTER TABLE patients DROP COLUMN exemption_details');
    for (const table of ['entries', 'therapies', 'prosthetic_prescriptions']) {
        db.exec(`ALTER TABLE ${table} DROP COLUMN source_entry_id`);
    }
}
