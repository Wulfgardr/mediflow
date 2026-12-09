import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { auditContextFromSession, requestIdFromRequest } from '@/lib/security/audit';
import { therapyUpdateSchema } from '@/lib/api-schemas/clinical-writes';
import { parseApiBody } from '@/lib/api-schemas/parse';
import { normalizeTherapyUpdateInput } from '@/lib/api-v1-clinical-write-normalization';
import { updateTherapyOperation } from '@/lib/therapy-write-operation';
import { parseTherapyDeleteInput, readTherapyJsonObject, safeTherapyExpectedVersion, therapyChangedFields, validateTherapyInput } from '@/lib/therapy-write-input';

export async function PUT(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const { id } = await params;
        const parsed = await readTherapyJsonObject(request, 'web', 'update');
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
        const rawBody = parsed.body;
        const expectedVersion = safeTherapyExpectedVersion(rawBody.version);
        if (expectedVersion === null) {
            return NextResponse.json({ error: 'Version is required' }, { status: 400 });
        }
        const shape = validateTherapyInput(rawBody, 'web', 'update');
        if (shape) return NextResponse.json({ error: shape.error }, { status: shape.status });
        const parsedBody = parseApiBody(therapyUpdateSchema, rawBody);
        if (!parsedBody.ok) return parsedBody.response;
        const normalized = normalizeTherapyUpdateInput({ ...parsedBody.data, startDate: parsedBody.data.startDate === 0 ? new Date(0) : parsedBody.data.startDate });
        if (!normalized.ok) return NextResponse.json({ error: normalized.error }, { status: 400 });
        const context = auditContextFromSession(session);
        const result = updateTherapyOperation({ request,
            therapyId: id, expectedVersion, values: normalized.values,
            changedFields: therapyChangedFields(normalized.values, rawBody), mode: 'web',
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API PUT /therapies/[id] error', error);
        return NextResponse.json({ error: 'Update Failed' }, { status: 500 });
    }
}

export async function DELETE(
    request: Request,
    { params }: { params: Promise<{ id: string }> }
) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const { id } = await params;
        const parsed = await readTherapyJsonObject(request, 'web', 'delete');
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
        const parsedBody = parseTherapyDeleteInput(parsed.body, 'web-delete');
        if (!parsedBody.ok) return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
        const expectedVersion = parsedBody.expectedVersion;
        const normalized = normalizeTherapyUpdateInput({
            deletedAt: parsedBody.body.deletedAt,
            deletionReason: parsedBody.body.deletionReason,
        });
        if (!normalized.ok) {
            return NextResponse.json({ error: normalized.error }, { status: 400 });
        }
        const context = auditContextFromSession(session);
        const result = updateTherapyOperation({ request,
            therapyId: id, expectedVersion, values: normalized.values,
            changedFields: ['deletedAt', 'deletionReason'], mode: 'web',
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API DELETE /therapies/[id] error', error);
        return NextResponse.json({ error: 'Delete Failed' }, { status: 500 });
    }
}
