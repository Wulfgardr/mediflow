import { createHash } from 'node:crypto';
import { and, eq, inArray, isNotNull, isNull, or } from 'drizzle-orm';
import { clinicalDayInRome } from './clinical-date';
import { activePatients } from './patient-lifecycle';
import { pendingReports, RESULTS_PENDING_AFTER_DAYS } from './patient-open-loops';
import { observations as o, patients as p, patientsToAmbulatories as sites, servicePrescriptionItems as i, servicePrescriptions as s } from './schema';
import type { workspaceListResponse } from './workspace-list-response';

type Read = Parameters<Parameters<typeof workspaceListResponse>[4]>[0];

export const reportColumns = {
    id: s.id, patientId: s.patientId, prescribedAt: s.prescribedAt, scheduledAt: s.scheduledAt,
    reportReceivedAt: s.reportReceivedAt, status: s.status, serviceName: s.serviceName, version: s.version,
};
export const itemColumns = {
    id: i.id, patientId: i.patientId, prescriptionId: i.prescriptionId, status: i.status,
    codeSystem: i.codeSystem, serviceCode: i.serviceCode, scheduledAt: i.scheduledAt, reportReceivedAt: i.reportReceivedAt,
    createdAt: i.createdAt, serviceName: i.serviceName, version: i.version,
};

export function reportWaits(tx: Read, site: string, generation: string, now = new Date()) {
    const limit = 10_000;
    const scope = tx.select({ id: p.id }).from(p).innerJoin(sites, eq(p.id, sites.patientId))
        .where(and(eq(sites.ambulatoryId, site), activePatients(), or(eq(p.isArchived, false), isNull(p.isArchived))));
    const prescriptions = tx.select({ ...reportColumns, firstName: p.firstName, lastName: p.lastName }).from(s)
        .innerJoin(p, eq(p.id, s.patientId)).where(inArray(s.patientId, scope)).limit(limit + 1).all();
    const items = tx.select(itemColumns).from(i).where(inArray(i.patientId, scope)).limit(limit + 1).all();
    const observations = tx.select({ patientId: o.patientId, servicePrescriptionItemId: o.servicePrescriptionItemId }).from(o)
        .where(and(inArray(o.patientId, scope), isNull(o.deletedAt), isNotNull(o.servicePrescriptionItemId))).limit(limit + 1).all();
    const parents = new Map(prescriptions.map(row => [row.id, row]));
    if (Math.max(items.length, prescriptions.length, observations.length) > limit
        || items.some(row => parents.get(row.prescriptionId)?.patientId !== row.patientId)) return [];
    const { loops, recent, complete } = pendingReports({ prescriptions, items, observations, now });
    if (!complete || loops.length > 500) return [];
    const waits = loops.map(({ patientId, label, status, sourceRef, readOnly }) => {
        const { firstName, lastName } = parents.get(sourceRef.prescriptionId)!;
        const key = [generation, site, patientId, !!readOnly, sourceRef.id];
        return { wait_ref: 'wt_' + createHash('sha256').update(JSON.stringify(key)).digest('hex'),
            firstName, lastName, exam: label, since: clinicalDayInRome(status.sinceDate) };
    });
    return [{ site, generation, read_at: now.toISOString(), complete, threshold_days: RESULTS_PENDING_AFTER_DAYS, recent, waits }];
}
