import 'server-only';
import type Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { buildAuditWriteInputFromRequest, writeAuditEventInTransaction } from '../security/audit';
import {
    applyProviderEgressSettingsChange, defaultProviderEgressSettings, parseStoredProviderEgressSettings, PROVIDER_EGRESS_SETTINGS_EVENT,
    PROVIDER_EGRESS_SETTINGS_KEY, providerEgressChangeFlags, ProviderEgressSettingsError, serializeProviderEgressSettings,
    type ProviderEgressSettings, type ProviderEgressSettingsChange,
} from './provider-egress-settings';

export type ProviderEgressSettingsActor = Readonly<{ request: Request; session: Parameters<typeof buildAuditWriteInputFromRequest>[1] }>;
type AuditRow = { event_id: string; redacted_metadata: string | null };

function latestSettingsEvent(connection: Database.Database): AuditRow | undefined {
    return connection.prepare(`SELECT event_id, redacted_metadata FROM audit_events
        WHERE event_type = ? AND outcome = 'success' ORDER BY rowid DESC LIMIT 1`).get(PROVIDER_EGRESS_SETTINGS_EVENT) as AuditRow | undefined;
}
function flags(row: AuditRow): readonly unknown[] {
    try {
        const metadata: unknown = JSON.parse(row.redacted_metadata ?? 'null');
        const value = (metadata as { flags?: unknown } | null)?.flags;
        return Array.isArray(value) ? value : [];
    } catch { return []; }
}

/** A stored value counts only if this archive's dedicated route wrote it and the audit trail says so; otherwise it is off. */
export function readProviderEgressSettingsFrom(connection: Database.Database): ProviderEgressSettings {
    const row = connection.prepare('SELECT value FROM settings WHERE key = ?').get(PROVIDER_EGRESS_SETTINGS_KEY) as { value: string } | undefined;
    if (row === undefined) return defaultProviderEgressSettings();
    let stored: ReturnType<typeof parseStoredProviderEgressSettings>;
    try { stored = parseStoredProviderEgressSettings(row.value); } catch { return defaultProviderEgressSettings('unattested'); }
    if (stored.attestation.archiveGeneration !== readSqliteArchiveGeneration(connection)) return defaultProviderEgressSettings('restored');
    const event = latestSettingsEvent(connection);
    if (!event || event.event_id !== stored.attestation.auditEventId || !flags(event).includes(stored.settings.revision)) return defaultProviderEgressSettings('unattested');
    return stored.settings;
}

export function writeProviderEgressSettingsTo(connection: Database.Database, expectedRevision: string,
    change: ProviderEgressSettingsChange, actor: ProviderEgressSettingsActor): ProviderEgressSettings {
    return connection.transaction(() => {
        const before = readProviderEgressSettingsFrom(connection);
        if (before.revision !== expectedRevision) throw new ProviderEgressSettingsError('revision_conflict');
        const after = applyProviderEgressSettingsChange(before, change);
        const auditEventId = writeAuditEventInTransaction(drizzle({ client: connection }), buildAuditWriteInputFromRequest(actor.request, actor.session, {
            eventType: PROVIDER_EGRESS_SETTINGS_EVENT, outcome: 'success', subjectType: 'settings',
            redactedMetadata: { reasonCode: 'settings_updated', flags: [after.revision, ...providerEgressChangeFlags(change)] } }));
        const value = serializeProviderEgressSettings(after, { archiveGeneration: readSqliteArchiveGeneration(connection), auditEventId });
        connection.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(PROVIDER_EGRESS_SETTINGS_KEY, value);
        return after;
    }).immediate();
}

async function connection(): Promise<Database.Database> {
    const { openDbServer } = await import('../db-server');
    return openDbServer();
}
export async function readProviderEgressSettings(): Promise<ProviderEgressSettings> {
    return readProviderEgressSettingsFrom(await connection());
}
export async function writeProviderEgressSettings(expectedRevision: string, change: ProviderEgressSettingsChange,
    actor: ProviderEgressSettingsActor): Promise<ProviderEgressSettings> {
    return writeProviderEgressSettingsTo(await connection(), expectedRevision, change, actor);
}
