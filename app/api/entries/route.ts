import { cookies } from 'next/headers';
import { workspaceListResponse } from '@/lib/workspace-list-response';
import { logServerError } from '@/lib/server-error-log';
import { rejectUnsealedV1Write } from '@/lib/api/v1/sealed-write';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { ofActivePatient } from '@/lib/patient-lifecycle';
import { dbServer } from '@/lib/db-server';
import { entries } from '@/lib/schema';
import { and, asc, desc, eq, isNull, type SQL } from 'drizzle-orm';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { auditContextFromSession, requestIdFromRequest } from '@/lib/security/audit';
import { prepareEntryCreate, readEntryJsonObject } from '@/lib/entry-write-input';
import { createEntryOperation } from '@/lib/entry-write-operation';
import { definePlaintextSortColumns, parseListParams } from '@/lib/list-query-params';

const ENTRY_SORT_COLUMNS = definePlaintextSortColumns('entries', {
    date: entries.date,
    createdAt: entries.createdAt,
    updatedAt: entries.updatedAt,
});

export async function GET(request: Request) {
    const selected = (await cookies()).get('ambulatory_id')?.value || null;
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const { searchParams } = new URL(request.url);
    const patientId = searchParams.get('patientId');
    const entryId = searchParams.get('entryId');
    const includeDeleted = searchParams.get('includeDeleted') === 'true';

    const parsed = parseListParams(searchParams, {
        table: 'entries',
        sortableColumns: Object.keys(ENTRY_SORT_COLUMNS),
        defaultOrderBy: 'date',
        defaultOrderDir: 'desc',
    });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { limit, offset, orderBy, orderDir } = parsed.params;

    try {
        return workspaceListResponse(request, session, dbServer, selected, tx => {
            const filters: SQL[] = [ofActivePatient(entries.patientId)];
            if (patientId) filters.push(eq(entries.patientId, patientId));
            if (entryId !== null) filters.push(eq(entries.id, entryId));
            if (!includeDeleted) filters.push(isNull(entries.deletedAt));
            const whereClause = and(...filters);

            const sortColumn = ENTRY_SORT_COLUMNS[(orderBy ?? 'date') as keyof typeof ENTRY_SORT_COLUMNS];
            const orderExpr = orderDir === 'asc' ? asc(sortColumn) : desc(sortColumn);

            let query = tx.select().from(entries).where(whereClause).orderBy(orderExpr).$dynamic();
            if (typeof limit === 'number') query = query.limit(limit);
            if (typeof offset === 'number') query = query.offset(offset);

            return query.all();
        });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Failed to fetch entries" }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const parsed = await readEntryJsonObject(request);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
        const patientId = typeof parsed.body.patientId === 'string' ? parsed.body.patientId.trim() : '';
        const prepared = prepareEntryCreate(parsed.body, 'web', patientId);
        if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: 400 });
        const sealedError = rejectUnsealedV1Write('entries', parsed.body);
        if (sealedError) return sealedError;
        const context = auditContextFromSession(session);
        const result = createEntryOperation({ patientId, id: prepared.id, values: prepared.values,
            changedFields: prepared.changedFields, mode: 'web', audit: {
                archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef, sourceSurface: context.sourceSurface,
                requestId: requestIdFromRequest(request), flags: [`auth:${context.authContext}`],
            } });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError("API POST /entries error", error);
        return NextResponse.json({ error: 'Create Failed' }, { status: 500 });
    }
}
