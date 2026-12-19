import { createHmac, randomBytes } from 'node:crypto';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { ofActivePatient } from '@/lib/patient-lifecycle';
import { dbServer } from '@/lib/db-server';
import { therapies } from '@/lib/schema';
import { and, asc, desc, eq, isNull, type SQL } from 'drizzle-orm';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { normalizeTherapyStatus, parseTherapyStatus } from '@/lib/status-normalization';
import { auditContextFromSession, requestIdFromRequest } from '@/lib/security/audit';
import { definePlaintextSortColumns, parseListParams } from '@/lib/list-query-params';
import { webTherapyCreateSchema } from '@/lib/api-schemas/clinical-writes';
import { parseApiBody } from '@/lib/api-schemas/parse';
import { apiInternalError } from '@/lib/api-error-response';
import { createTherapyOperation } from '@/lib/therapy-write-operation';
import { readTherapyJsonObject, therapyCreateId, therapyChangedFields, validateTherapyInput } from '@/lib/therapy-write-input';

const THERAPY_SORT_COLUMNS = definePlaintextSortColumns('therapies', {
    startDate: therapies.startDate,
    endDate: therapies.endDate,
    createdAt: therapies.createdAt,
    updatedAt: therapies.updatedAt,
});

export async function GET(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    const { searchParams } = new URL(request.url);
    const patientId = searchParams.get('patientId');

    const parsed = parseListParams(searchParams, {
        table: 'therapies',
        sortableColumns: Object.keys(THERAPY_SORT_COLUMNS),
        defaultOrderBy: 'startDate',
        defaultOrderDir: 'desc',
    });
    if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
    const { limit, offset, orderBy, orderDir } = parsed.params;

    try {
        const filters: SQL[] = [isNull(therapies.deletedAt), ofActivePatient(therapies.patientId)];
        if (patientId) filters.push(eq(therapies.patientId, patientId));
        const whereClause = and(...filters);

        const sortColumn = THERAPY_SORT_COLUMNS[(orderBy ?? 'startDate') as keyof typeof THERAPY_SORT_COLUMNS];
        const orderExpr = orderDir === 'asc' ? asc(sortColumn) : desc(sortColumn);

        let query = dbServer.select().from(therapies).where(whereClause).orderBy(orderExpr).$dynamic();
        if (typeof limit === 'number') query = query.limit(limit);
        if (typeof offset === 'number') query = query.offset(offset);

        const data = await query;
        const normalizedData = data.map((therapy) => ({
            ...therapy,
            status: normalizeTherapyStatus(therapy.status),
        }));
        return NextResponse.json(normalizedData);
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        return NextResponse.json({ error: "Failed" }, { status: 500 });
    }
}

const reviewKey = randomBytes(32);

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        if (Array.from(request.headers.keys()).some(name => name.startsWith('x-dossier-'))) return NextResponse.json({ status: 'denied' }, { status: 400 });
        const parsed = await readTherapyJsonObject(request, 'web', 'create');
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
        const { reconciliation } = parsed.body;
        delete parsed.body.reconciliation;
        if (reconciliation !== undefined && (session.authChannel !== 'web' || parsed.body.dossierReview !== undefined
            || parsed.body.status !== 'unverified' || parsed.body.startDate !== null)) return NextResponse.json({ status: 'denied' }, { status: 400 });
        const review = parsed.body.dossierReview === true;
        const dossier = parsed.body.dossierReview === 'commit';
        if (review || dossier) delete parsed.body.dossierReview;
        const shape = validateTherapyInput(parsed.body, 'web', 'create');
        if (shape) return NextResponse.json({ error: shape.error }, { status: shape.status });
        const parsedBody = parseApiBody(webTherapyCreateSchema, parsed.body);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const { patientId, drugName, aic = null, atc = null, activePrinciple = null, dosage,
            motivation = null, diagnosisCode = null, diagnosisName = null, status = 'active' } = body;
        const normalizedStatus = parseTherapyStatus(status);
        if (!normalizedStatus) return NextResponse.json({ error: 'Invalid therapy status' }, { status: 400 });
        const newId = therapyCreateId(parsed.body);
        const therapyValues = {
            id: newId, patientId, drugName, aic, atc, activePrinciple, dosage, motivation, diagnosisCode, diagnosisName,
            status: normalizedStatus, startDate: body.startDate === null ? null : new Date(body.startDate),
            reportedOn: body.reportedOn, reportSource: body.reportSource,
            endDate: body.endDate ? new Date(body.endDate) : null,
            version: 1, createdAt: new Date(), updatedAt: new Date(),
            deletedAt: null, deletionReason: null,
        };
        if (review || dossier) {
            const { startDate, endDate } = therapyValues;
            const nonce = review ? randomBytes(8).toString('hex') : newId.slice(8, 24);
            const payload = JSON.stringify([nonce, patientId, drugName, activePrinciple, dosage, normalizedStatus, startDate, endDate, body.reportedOn, body.reportSource]);
            const id = 'dossier-' + nonce + createHmac('sha256', reviewKey).update(payload).digest('hex').slice(0, 40);
            if (session.authChannel !== 'web' || (startDate ? startDate.getTime() > new Date().setHours(23, 59, 59, 999) : body.reportSource !== 'document' || normalizedStatus !== 'active' || endDate)) return NextResponse.json({ status: 'denied' }, { status: 400 });
            if (review) return NextResponse.json({ id });
            if (id !== newId) return NextResponse.json({ status: 'denied' }, { status: 400 });
        }
        const context = auditContextFromSession(session);
        const result = createTherapyOperation({
            patientId: body.patientId, therapyId: newId, values: therapyValues,
            changedFields: therapyChangedFields(therapyValues, parsed.body), mode: 'web', dossier, reconciliation,
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        return apiInternalError('POST /api/therapies', error);
    }
}
