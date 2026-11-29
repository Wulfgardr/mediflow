import { and, desc, eq, gte, lte } from 'drizzle-orm';
import { dbServer } from './db-server';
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

function toIsoString(value: unknown): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

function toEntrySummary(entry: typeof entries.$inferSelect): EntrySummary {
    return {
        id: entry.id,
        patientId: entry.patientId,
        type: entry.type,
        title: entry.title,
        date: toIsoString(entry.date) ?? new Date(0).toISOString(),
        content: entry.content,
        setting: entry.setting ?? null,
        metadata: entry.metadata ?? null,
        attachments: entry.attachments ?? null,
        deletedAt: toIsoString(entry.deletedAt),
        deletionReason: entry.deletionReason ?? null,
        version: entry.version,
        recordedBy: entry.recordedBy ?? null,
        createdAt: toIsoString(entry.createdAt),
        updatedAt: toIsoString(entry.updatedAt),
    };
}

export async function listNetworkScopedEntries(
    patientId: string,
    scopeAmbulatoryId: string,
    filters: NetworkEntryListFilters = {}
): Promise<EntrySummary[]> {
    const whereFilters = [
        eq(entries.patientId, patientId),
        eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
    ];
    if (filters.type) whereFilters.push(eq(entries.type, filters.type));
    if (filters.dateFrom) whereFilters.push(gte(entries.date, filters.dateFrom));
    if (filters.dateTo) whereFilters.push(lte(entries.date, filters.dateTo));

    const query = dbServer
        .select({ entry: entries })
        .from(entries)
        .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
        .where(and(...whereFilters))
        .orderBy(desc(entries.date));

    const rows = filters.limit ? await query.limit(filters.limit) : await query;
    return rows.map((row) => toEntrySummary(row.entry));
}

export async function listNetworkScopedEntriesForAmbulatory(
    scopeAmbulatoryId: string,
    filters: NetworkEntryListFilters = {}
): Promise<EntrySummary[]> {
    const whereFilters = [eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId)];
    if (filters.type) whereFilters.push(eq(entries.type, filters.type));
    if (filters.dateFrom) whereFilters.push(gte(entries.date, filters.dateFrom));
    if (filters.dateTo) whereFilters.push(lte(entries.date, filters.dateTo));

    const query = dbServer
        .select({ entry: entries })
        .from(entries)
        .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
        .where(and(...whereFilters))
        .orderBy(desc(entries.date));

    const rows = filters.limit ? await query.limit(filters.limit) : await query;
    return rows.map((row) => toEntrySummary(row.entry));
}

export async function getNetworkScopedEntry(
    patientId: string,
    entryId: string,
    scopeAmbulatoryId: string
): Promise<EntrySummary | null> {
    const row = await dbServer
        .select({ entry: entries })
        .from(entries)
        .innerJoin(patientsToAmbulatories, eq(entries.patientId, patientsToAmbulatories.patientId))
        .where(and(
            eq(entries.id, entryId),
            eq(entries.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
        ))
        .get();

    return row ? toEntrySummary(row.entry) : null;
}
