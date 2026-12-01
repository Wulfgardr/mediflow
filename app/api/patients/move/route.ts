import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { canIncrementVersion } from '@/lib/version-concurrency';
import { dbServer } from '@/lib/db-server';
import { ambulatories, patients, patientsToAmbulatories } from '@/lib/schema';
import { and, eq, inArray } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { patientMoveSchema } from '@/lib/api-schemas/patient-bulk';
import { parseApiBody } from '@/lib/api-schemas/parse';
import { readBoundedJsonBody } from '@/lib/bounded-request-body';
import { auditContextFromSession, requestIdFromRequest, withAuditContextMetadata, writeAuditEventInTransaction } from '@/lib/security/audit';
import { buildPatientVersionConflictPayload } from '@/lib/patient-concurrency';
import { findPatientIdentifierConflict } from '@/lib/patient-identifier-conflict';
// WUL-306 (ADR 0066): bulk reads treat soft-deleted patients as missing
import { activePatients } from '@/lib/patient-lifecycle';

const MOVE_JSON_MAX_BYTES = 262_144;

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const body = await readBoundedJsonBody(request, MOVE_JSON_MAX_BYTES, 'request-json',
            { signal: request.signal, deadline: Infinity });
        if (!body.ok) return NextResponse.json({ error: body.status === 413 ? 'JSON payload too large' : 'Invalid JSON body' }, { status: body.status });
        const parsedBody = parseApiBody(patientMoveSchema, body.value);
        if (!parsedBody.ok) return parsedBody.response;
        const { patientIds, patientVersions, targetAmbulatoryId, sourceAmbulatoryId } = parsedBody.data;

        const auditContext = auditContextFromSession(session);
        const requestId = requestIdFromRequest(request);

        // WUL-268 (STREAM A): membership delete + insert + primary-ownership update
        // must land atomically. better-sqlite3 transactions are synchronous, so no
        // awaits inside the callback (see app/api/system/backup-restore).
        const result = dbServer.transaction((tx): { status: 200 | 404 | 409; value: Record<string, unknown> } => {
            const target = tx
                .select({ id: ambulatories.id })
                .from(ambulatories)
                .where(eq(ambulatories.id, targetAmbulatoryId))
                .get();
            if (!target) {
                return { status: 404, value: { error: 'Target ambulatory not found' } };
            }

            const existingPatients = tx
                .select({
                    id: patients.id,
                    version: patients.version,
                    updatedAt: patients.updatedAt,
                    isArchived: patients.isArchived,
                    identifierType: patients.identifierType,
                    taxCode: patients.taxCode,
                    ambulatoryId: patients.ambulatoryId,
                })
                .from(patients)
                .where(and(inArray(patients.id, patientIds), activePatients()))
                .all();
            const existingIds = new Set(existingPatients.map((patient) => patient.id));
            const missingPatientIds = patientIds.filter((id) => !existingIds.has(id));
            if (missingPatientIds.length > 0) {
                return { status: 404, value: { error: 'Some patients were not found', missingPatientIds } };
            }

            for (const patient of existingPatients) {
                const expectedVersion = patientVersions[patient.id];
                if (patient.version !== expectedVersion) {
                    return {
                        status: 409,
                        value: buildPatientVersionConflictPayload(expectedVersion, patient.id, patient),
                    };
                }
            }

            // Complete batch preflight before deleting or inserting any membership.
            for (const patient of existingPatients) {
                if (!canIncrementVersion(patient.version)) return { status: 409,
                    value: buildPatientVersionConflictPayload(patientVersions[patient.id], patient.id, patient) };
            }

            const conflict = findPatientIdentifierConflict(tx, existingPatients, {
                membershipChange: { operation: 'move', targetAmbulatoryId, sourceAmbulatoryId },
            });
            if (conflict) return { status: 409, value: conflict };

            if (sourceAmbulatoryId) {
                tx.delete(patientsToAmbulatories)
                    .where(and(
                        eq(patientsToAmbulatories.ambulatoryId, sourceAmbulatoryId),
                        inArray(patientsToAmbulatories.patientId, patientIds)
                    ))
                    .run();
            }

            tx.insert(patientsToAmbulatories)
                .values(patientIds.map((patientId: string) => ({
                    patientId,
                    ambulatoryId: targetAmbulatoryId
                })))
                .onConflictDoNothing()
                .run();

            const updatedVersions: Record<string, number> = {};
            const updatedAt = new Date();
            for (const patient of existingPatients) {
                const nextVersion = patient.version + 1;
                const updateResult = tx.update(patients)
                    .set({ ambulatoryId: targetAmbulatoryId, version: nextVersion, updatedAt })
                    .where(and(eq(patients.id, patient.id), eq(patients.version, patient.version), activePatients()))
                    .run();
                if (updateResult.changes !== 1) {
                    throw new Error('Patient version changed during move');
                }
                writeAuditEventInTransaction(tx, {
                    eventType: 'patient.updated', outcome: 'success',
                    archiveGeneration: auditContext.archiveGeneration, actorType: auditContext.actorType, actorRef: auditContext.actorRef,
                    subjectType: 'patient', subjectRef: patient.id,
                    sourceSurface: auditContext.sourceSurface, requestId,
                    redactedMetadata: withAuditContextMetadata(auditContext, {
                        changedFields: ['ambulatoryId', 'ambulatoryMemberships'],
                        resourceVersion: nextVersion, flags: ['membership:moved'],
                    }),
                });
                updatedVersions[patient.id] = nextVersion;
            }

            return {
                status: 200,
                value: {
                    success: true,
                    count: patientIds.length,
                    targetAmbulatoryId,
                    sourceAmbulatoryId: sourceAmbulatoryId ?? null,
                    patientVersions: updatedVersions,
                },
            };
        }, { behavior: 'immediate' });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError("Move patients error", error);
        return NextResponse.json({ error: "Failed to move patients" }, { status: 500 });
    }
}
