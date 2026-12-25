import { logServerError } from './server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { dbServer } from '@/lib/db-server';
import { ambulatories, patients, patientsToAmbulatories } from '@/lib/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { patientAssignSchema } from '@/lib/api-schemas/patient-bulk';
import { parseApiBody } from '@/lib/api-schemas/parse';
import { readBoundedJsonBody } from '@/lib/bounded-request-body';
import { auditContextFromSession, requestIdFromRequest, withAuditContextMetadata, writeAuditEventInTransaction } from '@/lib/security/audit';
import { activePatients } from '@/lib/patient-lifecycle';
import { buildPatientVersionConflictPayload } from '@/lib/patient-concurrency';
import { findPatientIdentifierConflict } from '@/lib/patient-identifier-conflict';

const MEMBERSHIP_JSON_MAX_BYTES = 262_144;

export async function assignPatientMemberships(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const body = await readBoundedJsonBody(request, MEMBERSHIP_JSON_MAX_BYTES, 'request-json',
            { signal: request.signal, deadline: Infinity });
        if (!body.ok) return NextResponse.json({ error: body.status === 413 ? 'JSON payload too large' : 'Invalid JSON body' }, { status: body.status });
        const parsedBody = parseApiBody(patientAssignSchema, body.value);
        if (!parsedBody.ok) return parsedBody.response;
        const { patientIds, patientVersions, targetAmbulatoryId: ambulatoryId } = parsedBody.data;

        const auditContext = auditContextFromSession(session);
        const requestId = requestIdFromRequest(request);
        const result = dbServer.transaction((tx): { status: 200 | 404 | 409; value: Record<string, unknown> } => {
            const target = tx.select({ id: ambulatories.id }).from(ambulatories)
                .where(eq(ambulatories.id, ambulatoryId)).get();
            if (!target) return { status: 404, value: { error: 'Target ambulatory not found' } };

            const existingPatients = tx.select({ id: patients.id, version: patients.version, updatedAt: patients.updatedAt,
                isArchived: patients.isArchived, identifierType: patients.identifierType, taxCode: patients.taxCode, ambulatoryId: patients.ambulatoryId }).from(patients)
                .where(and(inArray(patients.id, patientIds), activePatients())).all();
            const existingIds = new Set(existingPatients.map((item) => item.id));
            const missingPatientIds = patientIds.filter((id) => !existingIds.has(id));
            if (missingPatientIds.length > 0) return { status: 404, value: { error: 'Some patients were not found', missingPatientIds } };

            for (const patient of existingPatients) {
                const expectedVersion = patientVersions[patient.id];
                if (patient.version !== expectedVersion) return {
                    status: 409, value: buildPatientVersionConflictPayload(expectedVersion, patient.id, patient),
                };
            }

            const conflict = findPatientIdentifierConflict(tx, existingPatients, {
                membershipChange: { operation: 'assign', targetAmbulatoryId: ambulatoryId },
            });
            if (conflict) return { status: 409, value: conflict };

            const memberships = tx.select({ patientId: patientsToAmbulatories.patientId })
                .from(patientsToAmbulatories).where(and(
                    eq(patientsToAmbulatories.ambulatoryId, ambulatoryId),
                    inArray(patientsToAmbulatories.patientId, patientIds),
                )).all();
            const linked = new Set(memberships.map((item) => item.patientId));
            for (const patientId of patientIds) {
                if (linked.has(patientId)) continue;
                const inserted = tx.insert(patientsToAmbulatories).values({ patientId, ambulatoryId }).run();
                if (inserted.changes !== 1) throw new Error('Membership mutation did not affect exactly one row');
                const expectedVersion = patientVersions[patientId];
                const nextVersion = expectedVersion + 1;
                const updated = tx.update(patients).set({ version: nextVersion, updatedAt: new Date() })
                    .where(and(eq(patients.id, patientId), eq(patients.version, expectedVersion), activePatients())).run();
                if (updated.changes !== 1) throw new Error('Membership patient version did not update exactly one row');
                writeAuditEventInTransaction(tx, {
                    eventType: 'patient.updated', outcome: 'success',
                    archiveGeneration: auditContext.archiveGeneration, actorType: auditContext.actorType, actorRef: auditContext.actorRef,
                    subjectType: 'patient', subjectRef: patientId,
                    sourceSurface: auditContext.sourceSurface, requestId,
                    redactedMetadata: withAuditContextMetadata(auditContext, {
                        changedFields: ['ambulatoryMemberships'], resourceVersion: nextVersion,
                        flags: ['membership:assigned'],
                    }),
                });
            }
            return { status: 200, value: { success: true, count: patientIds.length } };
        }, { behavior: 'immediate' });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('Assign patients', error);
        return NextResponse.json({ error: 'Failed to assign patients' }, { status: 500 });
    }
}
