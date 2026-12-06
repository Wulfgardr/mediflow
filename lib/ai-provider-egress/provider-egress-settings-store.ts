import 'server-only';
import type Database from 'better-sqlite3';
import { readSqliteArchiveGeneration } from '../archive-generation';
import { buildAuditWriteInputFromRequest, writeAuditEventInTransaction } from '../security/audit';
import {
    applyProviderEgressSettingsChange, confirmedProviderEgressSettings, defaultProviderEgressSettings, parseStoredProviderEgressSettings,
    PROVIDER_EGRESS_SETTINGS_EVENT, PROVIDER_EGRESS_SETTINGS_KEY, providerEgressChangeFlags, ProviderEgressSettingsError,
    serializeProviderEgressSettings, unconfirmedProviderEgressSettings,
    type ProviderEgressSettings, type ProviderEgressSettingsChange,
} from './provider-egress-settings';

export type ProviderEgressSettingsActor = Readonly<{ request: Request; session: Parameters<typeof buildAuditWriteInputFromRequest>[1] }>;
type Attestation = Readonly<{ revision: string; archiveGeneration: string }>;
let attestation: Attestation | null = null;

/** Only what the dedicated route affirmed in this process, for this archive, counts; any other stored row is a choice to reconfirm. */
export function readProviderEgressSettingsFrom(connection: Database.Database): ProviderEgressSettings {
    const row = connection.prepare('SELECT value FROM settings WHERE key = ?').get(PROVIDER_EGRESS_SETTINGS_KEY) as { value: string } | undefined;
    if (row === undefined) return defaultProviderEgressSettings();
    let stored: ReturnType<typeof parseStoredProviderEgressSettings>;
    try { stored = parseStoredProviderEgressSettings(row.value); } catch { return defaultProviderEgressSettings(); }
    const affirmed = attestation;
    if (affirmed && affirmed.revision === stored.revision && affirmed.archiveGeneration === readSqliteArchiveGeneration(connection)) {
        return confirmedProviderEgressSettings(stored);
    }
    return unconfirmedProviderEgressSettings(stored);
}

type AuditTransaction = Parameters<typeof writeAuditEventInTransaction>[0];
export function writeProviderEgressSettingsTo(connection: Database.Database, audit: AuditTransaction, expectedRevision: string,
    change: ProviderEgressSettingsChange, actor: ProviderEgressSettingsActor): ProviderEgressSettings {
    const written = connection.transaction(() => {
        const before = readProviderEgressSettingsFrom(connection);
        if (before.revision !== expectedRevision) throw new ProviderEgressSettingsError('revision_conflict');
        const after = applyProviderEgressSettingsChange(before, change);
        writeAuditEventInTransaction(audit, buildAuditWriteInputFromRequest(actor.request, actor.session, {
            eventType: PROVIDER_EGRESS_SETTINGS_EVENT, outcome: 'success', subjectType: 'settings',
            redactedMetadata: { reasonCode: 'settings_updated', flags: [after.revision, ...providerEgressChangeFlags(change)] } }));
        connection.prepare('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
            .run(PROVIDER_EGRESS_SETTINGS_KEY, serializeProviderEgressSettings(after));
        return { after, archiveGeneration: readSqliteArchiveGeneration(connection) };
    }).immediate();
    attestation = Object.freeze({ revision: written.after.revision, archiveGeneration: written.archiveGeneration });
    return written.after;
}

const database = () => import('../db-server');
export async function readProviderEgressSettings(): Promise<ProviderEgressSettings> {
    return readProviderEgressSettingsFrom((await database()).openDbServer());
}
export async function writeProviderEgressSettings(expectedRevision: string, change: ProviderEgressSettingsChange,
    actor: ProviderEgressSettingsActor): Promise<ProviderEgressSettings> {
    const { dbServer, openDbServer } = await database();
    return writeProviderEgressSettingsTo(openDbServer(), dbServer, expectedRevision, change, actor);
}
