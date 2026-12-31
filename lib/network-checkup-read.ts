import { apiRecordDates, toApiV1IsoString as toIsoString } from './api-v1-route-helpers';
import { and, asc, desc, eq, gte, inArray, lte, type SQL } from 'drizzle-orm';
import { dbServer } from './db-server';
import type { CheckupSummary } from './api/v1/types';
import { checkups, patientsToAmbulatories } from './schema';
import { ofActivePatient } from './patient-lifecycle';
import { normalizeCheckupStatus, checkupStatusFilterValues } from './status-normalization';

type NetworkCheckupListFilters = {
    limit?: number | null;
    status?: string | string[] | null;
    dateFrom?: Date | null;
    dateTo?: Date | null;
};

export const NETWORK_CHECKUP_READ_CAPABILITY = 'network.replica.readonly-checkups';
export const NETWORK_AGENDA_READ_CAPABILITY = 'network.replica.readonly-agenda';

function toCheckupSummary(checkup: typeof checkups.$inferSelect): CheckupSummary {
    const { id, patientId, title, notes, source, version, deletionReason } = checkup;
    return {
        ...apiRecordDates(checkup),
        id, patientId, title, notes, source, version, deletionReason,
        date: toIsoString(checkup.date) ?? new Date(0).toISOString(),
        status: normalizeCheckupStatus(checkup.status),
    };
}

function scopedCheckups(filters: (SQL | undefined)[]) {
    return dbServer
        .select({ checkup: checkups })
        .from(checkups)
        .innerJoin(patientsToAmbulatories, eq(checkups.patientId, patientsToAmbulatories.patientId))
        .where(and(...filters));
}

async function listCheckups(scopeAmbulatoryId: string, filters: NetworkCheckupListFilters, order: SQL,
    patientFilter?: SQL): Promise<CheckupSummary[]> {
    const statusFilterValues = [filters.status].flat()
        .filter((status): status is string => Boolean(status))
        .flatMap((status) => checkupStatusFilterValues(status));
    const whereFilters = [
        patientFilter,
        eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
    ];
    if (statusFilterValues.length > 0) whereFilters.push(inArray(checkups.status, statusFilterValues));
    if (filters.dateFrom) whereFilters.push(gte(checkups.date, filters.dateFrom));
    if (filters.dateTo) whereFilters.push(lte(checkups.date, filters.dateTo));

    const query = scopedCheckups(whereFilters).orderBy(order);

    const rows = filters.limit ? await query.limit(filters.limit) : await query;
    return rows.map((row) => toCheckupSummary(row.checkup));
}

export function listNetworkScopedCheckups(
    patientId: string,
    scopeAmbulatoryId: string,
    filters: NetworkCheckupListFilters = {}
): Promise<CheckupSummary[]> {
    return listCheckups(scopeAmbulatoryId, filters, desc(checkups.date), eq(checkups.patientId, patientId));
}

export function listNetworkScopedCheckupsForAmbulatory(
    scopeAmbulatoryId: string,
    filters: NetworkCheckupListFilters = {}
): Promise<CheckupSummary[]> {
    return listCheckups(scopeAmbulatoryId, filters, asc(checkups.date));
}

export async function getNetworkScopedCheckup(
    patientId: string,
    checkupId: string,
    scopeAmbulatoryId: string
): Promise<CheckupSummary | null> {
    const row = await scopedCheckups([
        eq(checkups.id, checkupId),
        eq(checkups.patientId, patientId),
        eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
    ]).get();

    return row ? toCheckupSummary(row.checkup) : null;
}
