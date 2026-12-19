import { rejectLockedFieldWrite } from '@/lib/locked-field-write-admission';
import { logServerError } from '@/lib/server-error-log';
import { rejectUnsealedV1Write } from '@/lib/api/v1/sealed-write';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { auditContextFromSession, requestIdFromRequest } from '@/lib/security/audit';
import { parseEntryDeleteInput, prepareEntryUpdate, readEntryJsonObject } from '@/lib/entry-write-input';
import { updateEntryOperation } from '@/lib/entry-write-operation';
import { localLegacyRevisionProtection } from '@/lib/diary-revision-legacy-write';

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
        const parsed = await readEntryJsonObject(request);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: parsed.status });
        const prepared = prepareEntryUpdate(parsed.body, 'web');
        if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: prepared.status });
        const sealedError = rejectUnsealedV1Write('entries', parsed.body);
        if (sealedError) return sealedError;
        const context = auditContextFromSession(session);
        const legacyRevisionProtection = localLegacyRevisionProtection(request, parsed.body.legacyRevisionProtection);
        const result = updateEntryOperation({ request, entryId: id, expectedVersion: prepared.expectedVersion, legacyRevisionProtection,
            values: prepared.values, changedFields: prepared.changedFields, mode: 'web', audit: {
                archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef, sourceSurface: context.sourceSurface,
                requestId: requestIdFromRequest(request), flags: [`auth:${context.authContext}`],
            } });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API PUT /entries/[id] error', error);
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
        const parsedBody = await parseEntryDeleteInput(request, 'web-delete');
        if (!parsedBody.ok) {
            return NextResponse.json({ error: parsedBody.error }, { status: parsedBody.status });
        }
        const refused = rejectLockedFieldWrite('entries', parsedBody.clientValues);
        if (refused) return NextResponse.json(refused.value, { status: refused.status });
        const prepared = prepareEntryUpdate(parsedBody.body, 'web', true);
        if (!prepared.ok) return NextResponse.json({ error: prepared.error }, { status: prepared.status });
        const context = auditContextFromSession(session);
        const result = updateEntryOperation({ request, entryId: id, expectedVersion: prepared.expectedVersion,
            values: prepared.values, changedFields: prepared.changedFields, mode: 'web', audit: {
                archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef, sourceSurface: context.sourceSurface,
                requestId: requestIdFromRequest(request), flags: [`auth:${context.authContext}`],
            } });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API DELETE /entries/[id] error', error);
        return NextResponse.json({ error: 'Delete Failed' }, { status: 500 });
    }
}
