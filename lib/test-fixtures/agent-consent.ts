import type Database from 'better-sqlite3';

export function withdrawConsent(database: Database.Database, mandateRef: string) {
    database.prepare('UPDATE agent_mandates SET allows_clinical_egress=0 WHERE id=?').run(mandateRef);
}
