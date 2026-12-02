import type Database from 'better-sqlite3';

export function removeVisitColumnsFromFixture(db: Database.Database): void {
    db.exec('ALTER TABLE patients DROP COLUMN exemption_details');
    for (const table of ['entries', 'therapies', 'prosthetic_prescriptions']) {
        db.exec(`ALTER TABLE ${table} DROP COLUMN source_entry_id`);
    }
}
