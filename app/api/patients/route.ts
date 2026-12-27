import { workspaceListResponse } from '@/lib/workspace-list-response';
import { reportWaits } from '@/lib/report-waits';
import { currentArchiveGeneration } from '@/lib/security/archive-session-generation';
import { rejectLockedFieldWrite } from '@/lib/locked-field-write-admission';
import { logServerError } from '@/lib/server-error-log';
import { hasPatientIdentifierConflict, PatientIdentifierConflictError, PATIENT_IDENTIFIER_DUPLICATE } from '@/lib/patient-identifier-conflict';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { readPatientJsonObject } from '@/lib/patient-json-object';
import { NextResponse } from 'next/server';
import { dbServer } from '@/lib/db-server';
import { patients, ambulatories, patientRetiredIds, patientsToAmbulatories } from '@/lib/schema';
import { v4 as uuidv4 } from 'uuid';
import { and, asc, desc, eq, getTableColumns } from 'drizzle-orm';
import { cookies } from 'next/headers';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { activePatients } from '@/lib/patient-lifecycle';
import { definePlaintextSortColumns, parseListParams } from '@/lib/list-query-params';

import * as patientCreateOwner from '@/lib/security/web-auth-lifecycle-owner-adapter';
import { patientCreateContexts, readPatientCreateLane } from '@/lib/security/patient-create-context';
import { createPatientAtPreviewDestination, PatientCreateFenceError, PatientCreateConflictError, PatientCreateDestinationNotFoundError } from '@/lib/patient-create-service';

const PATIENT_SORT_COLUMNS = definePlaintextSortColumns('patients', {
    updatedAt: patients.updatedAt,
    createdAt: patients.createdAt,
    lastName: patients.lastName,
    firstName: patients.firstName,
    birthDate: patients.birthDate,
});
const PATIENT_LOOKUP_COLUMNS = definePlaintextSortColumns('patients', {
    id: patients.id, firstName: patients.firstName, lastName: patients.lastName,
    taxCode: patients.taxCode, isArchived: patients.isArchived, deletedAt: patients.deletedAt,
});
const { documentInsights: _documentInsights, deletionReason: _deletionReason, archiveNote: _archiveNote, ...PATIENT_DIRECTORY_COLUMNS } = getTableColumns(patients);
import { normalizePatientCreateInput } from '@/lib/patient-write-normalization';
import {
    auditContextFromSession,
    listChangedFields,
    requestIdFromRequest,
    withAuditContextMetadata,
    writeAuditEventInTransaction,
} from '@/lib/security/audit';

export async function GET(request: Request) {
    const selected = (await cookies()).get('ambulatory_id')?.value || null;
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const { searchParams } = new URL(request.url);
    if (searchParams.get('view') === 'awaiting-reports') {
        if (!selected || searchParams.get('limit') !== '0') return NextResponse.json({}, { status: 400 });
        return workspaceListResponse(request, session, dbServer, selected, tx => reportWaits(tx, selected, currentArchiveGeneration()));
    }
    const parsed = parseListParams(searchParams, {
        table: 'patients',
        sortableColumns: Object.keys(PATIENT_SORT_COLUMNS),
        defaultOrderBy: 'updatedAt',
        defaultOrderDir: 'desc',
        allowMetadataOnly: true,
        allowLookup: true,
    });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { limit, offset, orderBy, orderDir, metadataOnly, lookupOnly } = parsed.params;

    try {
        return workspaceListResponse(request, session, dbServer, selected, (tx, ambulatoryId) => {
            if (!ambulatoryId) return [];
            const sortColumn = PATIENT_SORT_COLUMNS[(orderBy ?? 'updatedAt') as keyof typeof PATIENT_SORT_COLUMNS];
            const orderExpr = orderDir === 'asc' ? asc(sortColumn) : desc(sortColumn);
            const columns = lookupOnly ? PATIENT_LOOKUP_COLUMNS : metadataOnly ? PATIENT_DIRECTORY_COLUMNS : getTableColumns(patients);

            let query = tx.select(columns)
                .from(patients)
                .innerJoin(patientsToAmbulatories, eq(patients.id, patientsToAmbulatories.patientId))
                .where(and(eq(patientsToAmbulatories.ambulatoryId, ambulatoryId), activePatients()))
                .orderBy(orderExpr)
                .$dynamic();
            if (typeof limit === 'number') query = query.limit(limit);
            if (typeof offset === 'number') query = query.offset(offset);

            return query.all();
        });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API GET /patients', error);
        return NextResponse.json({ error: "Failed to fetch patients" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    const lane = readPatientCreateLane(request.headers);
    if (lane.kind === 'invalid') return NextResponse.json({ error: 'Invalid patient create precondition' }, { status: 400 });

    try {
        const parsed = await readPatientJsonObject(request);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error, ...('code' in parsed ? { code: parsed.code } : {}) }, { status: parsed.status });
        const body = parsed.body;

        // The fenced lane never reads selection cookies/defaults. Target is fixed in
        // the server's preview entry and checked again in the synchronous transaction.
        let ambulatoryId: string | undefined;
        if (lane.kind === 'legacy') {
            const cookieStore = await cookies();
            ambulatoryId = cookieStore.get('ambulatory_id')?.value;
            if (!ambulatoryId) {
                const defaultAmb = await dbServer.select().from(ambulatories).where(eq(ambulatories.isDefault, true)).limit(1);
                if (defaultAmb.length > 0) ambulatoryId = defaultAmb[0].id;
            }
        }

        const refused = rejectLockedFieldWrite('patients', body);
        if (refused) return NextResponse.json(refused.value, { status: refused.status });
        const normalized = normalizePatientCreateInput(body, {
            id: uuidv4,
            ambulatoryId: ambulatoryId || null,
        });
        if (!normalized.ok) {
            return NextResponse.json({ error: normalized.error }, { status: 400 });
        }

        /* host-derived audit identity is resolved before synchronous SQLite work. */
        const auditContext = auditContextFromSession(session);
        const requestId = requestIdFromRequest(request);
        const writeCreateAudit = (tx: Parameters<Parameters<typeof dbServer.transaction>[0]>[0],
            values: typeof normalized.values) => {
            writeAuditEventInTransaction(tx, {
                eventType: 'patient.created', outcome: 'success',
                archiveGeneration: auditContext.archiveGeneration, actorType: auditContext.actorType, actorRef: auditContext.actorRef,
                subjectType: 'patient', subjectRef: values.id,
                sourceSurface: auditContext.sourceSurface, requestId,
                redactedMetadata: withAuditContextMetadata(auditContext, {
                    changedFields: listChangedFields(values as Record<string, unknown>,
                        ['id', 'version', 'createdAt', 'updatedAt']),
                    resourceVersion: 1,
                }),
            });
        };

        if (lane.kind === 'fenced') {
            createPatientAtPreviewDestination({
                transaction: operation => dbServer.transaction(tx => operation({
                    targetExists: id => Boolean(tx.select({ id: ambulatories.id }).from(ambulatories).where(eq(ambulatories.id, id)).get()),
                    insertPatient: values => {
                        if (tx.select({ id: patientRetiredIds.id }).from(patientRetiredIds).where(eq(patientRetiredIds.id, values.id)).get()
                            || tx.select({ id: patients.id }).from(patients).where(eq(patients.id, values.id)).get()) throw new PatientCreateConflictError();
                        if (hasPatientIdentifierConflict(tx, { ...values, identifierType: values.identifierType ?? 'cf' })) throw new PatientIdentifierConflictError();
                        tx.insert(patients).values(values).run();
                    },
                    insertMembership: (patientId, targetId) => {
                        tx.insert(patientsToAmbulatories).values({ patientId, ambulatoryId: targetId }).run();
                        writeCreateAudit(tx, { ...normalized.values, ambulatoryId: targetId });
                    },
                }), { behavior: 'immediate' }),
            }, patientCreateContexts(patientCreateOwner), session, lane.precondition, normalized.values);
        } else {
            // WUL-268 (STREAM A): patient, membership, and required audit commit together.
            dbServer.transaction((tx) => {
                // Destination admission precedes identity lookup; do not disclose collisions for an invalid parent.
                if (normalized.values.ambulatoryId && !tx.select({ id: ambulatories.id }).from(ambulatories)
                    .where(eq(ambulatories.id, normalized.values.ambulatoryId)).get()) throw new PatientCreateDestinationNotFoundError();
                if (tx.select({ id: patientRetiredIds.id }).from(patientRetiredIds).where(eq(patientRetiredIds.id, normalized.values.id)).get()
                    || tx.select({ id: patients.id }).from(patients).where(eq(patients.id, normalized.values.id)).get()) throw new PatientCreateConflictError();
                if (hasPatientIdentifierConflict(tx, { ...normalized.values, identifierType: normalized.values.identifierType ?? 'cf' })) throw new PatientIdentifierConflictError();
                tx.insert(patients).values(normalized.values).run();

                if (normalized.values.ambulatoryId) {
                    tx.insert(patientsToAmbulatories)
                        .values({ patientId: normalized.values.id, ambulatoryId: normalized.values.ambulatoryId })
                        .onConflictDoNothing()
                        .run();
                }
                writeCreateAudit(tx, normalized.values);
            }, { behavior: 'immediate' });

        }

        return NextResponse.json({ id: normalized.values.id }, { status: 201 });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        if (error instanceof PatientIdentifierConflictError) return NextResponse.json(PATIENT_IDENTIFIER_DUPLICATE, { status: 409 });
        if (error instanceof PatientCreateDestinationNotFoundError) return NextResponse.json({ error: 'Ambulatory not found' }, { status: 404 });
        if (error instanceof PatientCreateConflictError) return NextResponse.json({ error: 'Patient create conflict' }, { status: 409 });
        if (lane.kind === 'fenced') {
            // Driver errors can contain bound data: no payload/nonce/error object in logs.
            return NextResponse.json({ error: error instanceof PatientCreateFenceError
                ? 'Patient create precondition denied; review again' : 'Failed to create patient' },
                { status: error instanceof PatientCreateFenceError ? 409 : 500 });
        }
        logServerError("API POST /patients error", error);
        return NextResponse.json({ error: "Failed to create patient" }, { status: 500 });
    }
}
