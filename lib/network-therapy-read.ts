import { and, desc, eq, gte, inArray, lte } from 'drizzle-orm';
import { dbServer } from './db-server';
import type { TherapySummary } from './api/v1/types';
import { therapies, patientsToAmbulatories } from './schema';
import { ofActivePatient } from './patient-lifecycle';
import { normalizeTherapyStatus, therapyStatusFilterValues } from './status-normalization';

type NetworkTherapyListFilters = {
    limit?: number | null;
    status?: string | null;
    dateFrom?: Date | null;
    dateTo?: Date | null;
};

export const NETWORK_THERAPY_READ_CAPABILITY = 'network.replica.readonly-therapies';

function toIsoString(date: Date | null): string | null {
    return date?.toJSON() ?? null;
}

function toTherapySummary(therapy: typeof therapies.$inferSelect): TherapySummary {
    return {
        id: therapy.id,
        patientId: therapy.patientId,
        drugName: therapy.drugName,
        aic: therapy.aic,
        atc: therapy.atc,
        activePrinciple: therapy.activePrinciple,
        dosage: therapy.dosage,
        motivation: therapy.motivation,
        diagnosisCode: therapy.diagnosisCode,
        diagnosisName: therapy.diagnosisName,
        status: normalizeTherapyStatus(therapy.status),
        startDate: toIsoString(therapy.startDate),
        endDate: toIsoString(therapy.endDate),
        version: therapy.version,
        createdAt: toIsoString(therapy.createdAt),
        updatedAt: toIsoString(therapy.updatedAt),
        deletedAt: toIsoString(therapy.deletedAt),
        deletionReason: therapy.deletionReason,
    };
}

export async function listNetworkScopedTherapies(
    patientId: string,
    scopeAmbulatoryId: string,
    filters: NetworkTherapyListFilters = {}
): Promise<TherapySummary[]> {
    const statusFilterValues = filters.status ? therapyStatusFilterValues(filters.status) : null;
    const whereFilters = [
        eq(therapies.patientId, patientId),
        eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
    ];
    if (statusFilterValues) whereFilters.push(inArray(therapies.status, statusFilterValues));
    if (filters.dateFrom) whereFilters.push(gte(therapies.startDate, filters.dateFrom));
    if (filters.dateTo) whereFilters.push(lte(therapies.startDate, filters.dateTo));

    const query = dbServer
        .select({ therapy: therapies })
        .from(therapies)
        .innerJoin(patientsToAmbulatories, eq(therapies.patientId, patientsToAmbulatories.patientId))
        .where(and(...whereFilters))
        .orderBy(desc(therapies.startDate));

    const rows = filters.limit ? await query.limit(filters.limit) : await query;
    return rows.map((row) => toTherapySummary(row.therapy));
}

export async function getNetworkScopedTherapy(
    patientId: string,
    therapyId: string,
    scopeAmbulatoryId: string
): Promise<TherapySummary | null> {
    const row = await dbServer
        .select({ therapy: therapies })
        .from(therapies)
        .innerJoin(patientsToAmbulatories, eq(therapies.patientId, patientsToAmbulatories.patientId))
        .where(and(
            eq(therapies.id, therapyId),
            eq(therapies.patientId, patientId),
            eq(patientsToAmbulatories.ambulatoryId, scopeAmbulatoryId), ofActivePatient(patientsToAmbulatories.patientId),
        ))
        .get();

    return row ? toTherapySummary(row.therapy) : null;
}
