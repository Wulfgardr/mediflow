import { apiRecordDates, toApiV1IsoString as toIsoString } from './api-v1-route-helpers';
import { and, desc, eq, gte, inArray, lte, type SQL } from 'drizzle-orm';
import { dbServer } from './db-server';
import { readDiaryState } from './diary-state';
import { entries, patientsToAmbulatories } from './schema';
import { ofActivePatient } from './patient-lifecycle';
import type { EntrySummary } from './api/v1/types';

type NetworkEntryListFilters = {
    limit?: number | null;
    type?: string | null;
    dateFrom?: Date | null;
    dateTo?: Date | null;
};

export const NETWORK_ENTRY_READ_CAPABILITY = 'network.replica.readonly-clinical-diary';
export const NETWORK_GLOBAL_ENTRY_READ_CAPABILITY = 'network.replica.readonly-clinical-diary-global';

function toEntrySummary(entry: typeof entries.$inferSelect): EntrySummary {
    const { id, patientId, type, title, content, setting, metadata, attachments, deletionReason, version,
        recordedBy } = entry;
    return {
        ...apiRecordDates(entry),
        id, patientId, type, title, content, setting, metadata, attachments, deletionReason, version,
        recordedBy,
        date: toIsoString(entry.date) ?? new Date(0).toISOString(),
    };
}

type Reader = Pick<typeof dbServer, 'select'>;

function scopedEntries(scopeAmbulatoryId: string, filters: (SQL | undefined)[], reader: Reader = dbServer) {
    return reader
        .select({ entry: entries })
        .from(entries)
        .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
        .where(and(eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId), ...filters));
}

function listEntries(scopeAmbulatoryId: string, filters: NetworkEntryListFilters, patientFilter?: SQL, reader?: Reader): EntrySummary[] {
    const whereFilters = [patientFilter];
    if (filters.type) whereFilters.push(eq(entries.type, filters.type));
    if (filters.dateFrom) whereFilters.push(gte(entries.date, filters.dateFrom));
    if (filters.dateTo) whereFilters.push(lte(entries.date, filters.dateTo));

    const query = scopedEntries(scopeAmbulatoryId, whereFilters, reader).orderBy(desc(entries.date));

    return (filters.limit ? query.limit(filters.limit) : query).all().map((row) => toEntrySummary(row.entry));
}

export function listNetworkScopedEntries(
    patientId: string,
    scopeAmbulatoryId: string,
    filters: NetworkEntryListFilters = {}
) {
    return dbServer.transaction(tx => ({
        rows: listEntries(scopeAmbulatoryId, filters, eq(entries.patientId, patientId), tx),
        ...readDiaryState(tx, patientId, inArray(entries.patientId, tx.select({ id: patientsToAmbulatories.patientId }).from(patientsToAmbulatories)
            .where(and(eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId))))),
    }));
}

export async function listNetworkScopedEntriesForAmbulatory(
    scopeAmbulatoryId: string,
    filters: NetworkEntryListFilters = {}
): Promise<EntrySummary[]> {
    return listEntries(scopeAmbulatoryId, filters);
}

export async function getNetworkScopedEntry(
    patientId: string,
    entryId: string,
    scopeAmbulatoryId: string
): Promise<EntrySummary | null> {
    const row = await scopedEntries(scopeAmbulatoryId, [eq(entries.id, entryId), eq(entries.patientId, patientId)]).get();

    return row ? toEntrySummary(row.entry) : null;
}
