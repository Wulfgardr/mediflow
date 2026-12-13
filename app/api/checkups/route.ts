import { cookies } from 'next/headers';
import { workspaceListResponse } from '@/lib/workspace-list-response';
import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { readCheckupJsonObject } from '@/lib/checkup-json-body';
import { NextResponse } from 'next/server';
import { ofActivePatient } from '@/lib/patient-lifecycle';
import { dbServer } from '@/lib/db-server';
import { checkups } from '@/lib/schema';
import { and, asc, desc, eq, getTableColumns, isNull, type SQL } from 'drizzle-orm';
import { v4 as uuidv4 } from 'uuid';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { normalizeCheckupStatus, parseCheckupStatus } from '@/lib/status-normalization';
import { auditContextFromSession, listChangedFields, requestIdFromRequest } from '@/lib/security/audit';
import { createCheckupOperation } from '@/lib/checkup-write-operation';
import { definePlaintextSortColumns, parseListParams } from '@/lib/list-query-params';
import { checkupCreateSchema } from '@/lib/api-schemas/clinical-writes';
import { parseApiBody } from '@/lib/api-schemas/parse';

const AGENDA_COLUMNS = {
    id: checkups.id, patientId: checkups.patientId, date: checkups.date,
    title: checkups.title, status: checkups.status, deletedAt: checkups.deletedAt,
};

const CHECKUP_SORT_COLUMNS = definePlaintextSortColumns('checkups', {
    date: checkups.date,
    createdAt: checkups.createdAt,
    updatedAt: checkups.updatedAt,
});

function parseRequiredDate(value: unknown): Date | null {
    if (typeof value !== 'string' && typeof value !== 'number') return null;
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

export async function GET(request: Request) {
    const selected = (await cookies()).get('ambulatory_id')?.value || null;
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const { searchParams } = new URL(request.url);
    const patientId = searchParams.get('patientId');
    const includeDeleted = searchParams.get('includeDeleted') === 'true';

    const parsed = parseListParams(searchParams, {
        table: 'checkups',
        allowMetadataOnly: true,
        sortableColumns: Object.keys(CHECKUP_SORT_COLUMNS),
        defaultOrderBy: 'date',
        defaultOrderDir: 'desc',
    });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { limit, offset, orderBy, orderDir } = parsed.params;

    try {
        return workspaceListResponse(request, session, dbServer, selected, tx => {
            const filters: SQL[] = [ofActivePatient(checkups.patientId)];
            if (patientId) filters.push(eq(checkups.patientId, patientId));
            if (!includeDeleted) filters.push(isNull(checkups.deletedAt));
            const whereClause = and(...filters);

            const sortColumn = CHECKUP_SORT_COLUMNS[(orderBy ?? 'date') as keyof typeof CHECKUP_SORT_COLUMNS];
            const orderExpr = orderDir === 'asc' ? asc(sortColumn) : desc(sortColumn);

            let query = tx.select(parsed.params.metadataOnly ? AGENDA_COLUMNS : getTableColumns(checkups)).from(checkups).where(whereClause).orderBy(orderExpr).$dynamic();
            if (typeof limit === 'number') query = query.limit(limit);
            if (typeof offset === 'number') query = query.offset(offset);

            const data = query.all();
            return data.map((checkup) => ({
                ...checkup,
                status: normalizeCheckupStatus(checkup.status),
            }));
        });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Failed to fetch checkups" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const envelope = await readCheckupJsonObject(request);
        if (!envelope.ok) return envelope.response;
        const rawBody = envelope.body;
        const parsedBody = parseApiBody(checkupCreateSchema, rawBody);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const auditBody = body as Record<string, unknown>;
        const normalizedStatus = body.status === undefined ? 'pending' : parseCheckupStatus(body.status);
        if (body.status !== undefined && !normalizedStatus) {
            return NextResponse.json({ error: 'Invalid checkup status' }, { status: 400 });
        }
        if (typeof body.patientId !== 'string' || body.patientId.trim().length === 0) {
            return NextResponse.json({ error: 'patientId required' }, { status: 400 });
        }
        if (typeof body.title !== 'string' || body.title.trim().length === 0) {
            return NextResponse.json({ error: 'title required' }, { status: 400 });
        }
        const checkupDate = parseRequiredDate(body.date);
        if (!checkupDate) {
            return NextResponse.json({ error: 'Valid checkup date required' }, { status: 400 });
        }

        const newId = body.id ?? uuidv4();

        const checkupValues = {
            id: newId,
            patientId: body.patientId,
            date: checkupDate,
            title: body.title,
            notes: body.notes ?? null,
            status: normalizedStatus ?? 'pending',
            source: body.source ?? 'manual',
            version: 1,
            createdAt: new Date(),
            updatedAt: new Date(),
            deletedAt: null,
            deletionReason: null,
        };
        // admission, row insert and required audit share one IMMEDIATE transaction.
        const context = auditContextFromSession(session);
        const result = createCheckupOperation({
            patientId: body.patientId, checkupId: String(newId), values: checkupValues, mode: 'web',
            changedFields: listChangedFields(auditBody, ['id']),
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError("Checkup create error", error);
        return NextResponse.json({ error: "Create Failed" }, { status: 500 });
    }
}
