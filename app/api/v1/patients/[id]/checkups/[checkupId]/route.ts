import { logServerError } from '@/lib/server-error-log';
import { rejectUnsealedV1Write } from '@/lib/api/v1/sealed-write';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { readCheckupJsonObject } from '@/lib/checkup-json-body';
// Codex: created 2026-02-06
import { NextResponse } from 'next/server';
import { ofActivePatient } from '@/lib/patient-lifecycle';
import { dbServer } from '@/lib/db-server';
import { checkups } from '@/lib/schema';
import { and, eq } from 'drizzle-orm';
import { requireLocalApiToken } from '@/lib/security/local-api-auth';
import { requireLocalApiActorSession } from '@/lib/security/server-auth';
import type { CheckupSummary } from '@/lib/api/v1/types';
import { normalizeCheckupUpdateInput } from '@/lib/api-v1-clinical-write-normalization';
import { normalizeCheckupStatus } from '@/lib/status-normalization';
import { auditContextFromRequest, listChangedFields, requestIdFromRequest } from '@/lib/security/audit';
import { updateCheckupOperation } from '@/lib/checkup-write-operation';
import { parseExpectedVersion } from '@/lib/version-concurrency';
import { parseClinicalDeleteBody } from '@/lib/api-v1-clinical-lifecycle';

function toIsoString(value: unknown): string | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(date.getTime()) ? null : date.toISOString();
}

// WUL-308: PHI-safe snapshot for the 409 version-conflict payload.
export async function GET(
    request: Request,
    { params }: { params: Promise<{ id: string; checkupId: string }> }
) {
    const authError = requireLocalApiToken(request);
    if (authError) return authError;

    try {
        const { id, checkupId } = await params;
        const checkup = await dbServer.select().from(checkups)
            .where(and(eq(checkups.id, checkupId), eq(checkups.patientId, id), ofActivePatient(checkups.patientId)))
            .get();

        if (!checkup) {
            return NextResponse.json({ error: 'Not found' }, { status: 404 });
        }

        const result: CheckupSummary = {
            id: checkup.id,
            patientId: checkup.patientId,
            date: toIsoString(checkup.date) ?? new Date(0).toISOString(),
            title: checkup.title,
            notes: checkup.notes ?? null,
            status: normalizeCheckupStatus(checkup.status),
            source: checkup.source ?? null,
            createdAt: toIsoString(checkup.createdAt),
            version: checkup.version,
            updatedAt: toIsoString(checkup.updatedAt),
            deletedAt: toIsoString(checkup.deletedAt),
            deletionReason: checkup.deletionReason ?? null,
        };

        return NextResponse.json(result);
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API GET /api/v1/patients/[id]/checkups/[checkupId] error', error);
        return NextResponse.json({ error: 'Failed to fetch checkup' }, { status: 500 });
    }
}

export async function PUT(
    request: Request,
    { params }: { params: Promise<{ id: string; checkupId: string }> }
) {
    const authError = requireLocalApiToken(request);
    if (authError) return authError;

    try {
        const auditSession = await requireLocalApiActorSession(request);
        const { id, checkupId } = await params;
        const envelope = await readCheckupJsonObject(request);
        if (!envelope.ok) return envelope.response;
        const body = envelope.body;
        // WUL-308: child PUTs require optimistic concurrency like the patient PUT.
        const expectedVersion = parseExpectedVersion(body.version);
        if (expectedVersion === null) {
            return NextResponse.json({ error: 'Version is required' }, { status: 400 });
        }

        const existing = await dbServer.select({ id: checkups.id }).from(checkups)
            .where(and(eq(checkups.id, checkupId), eq(checkups.patientId, id)))
            .get();
        if (!existing) {
            return NextResponse.json({ error: 'Not found' }, { status: 404 });
        }

        const normalized = normalizeCheckupUpdateInput(body);
        if (!normalized.ok) {
            return NextResponse.json({ error: normalized.error }, { status: 400 });
        }

        // host audit context is resolved before the synchronous IMMEDIATE mutation.
        const persistedSealedError = rejectUnsealedV1Write('checkups', body);
        if (persistedSealedError) return persistedSealedError;
        const context = auditContextFromRequest(request, auditSession);
        const result = updateCheckupOperation({ request,
            patientId: id, checkupId: checkupId, expectedVersion, values: normalized.values, mode: 'v1',
            changedFields: listChangedFields(body, ['version']),
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API PUT /api/v1/patients/[id]/checkups/[checkupId] error', error);
        return NextResponse.json({ error: 'Failed to update checkup' }, { status: 500 });
    }
}

export async function DELETE(
    request: Request,
    { params }: { params: Promise<{ id: string; checkupId: string }> }
) {
    const authError = requireLocalApiToken(request);
    if (authError) return authError;

    try {
        const auditSession = await requireLocalApiActorSession(request);
        const { id, checkupId } = await params;
        // WUL-308: DELETE writes a version-guarded soft-delete tombstone like entries.
        const parsedBody = await parseClinicalDeleteBody(request);
        if (!parsedBody.ok) {
            return NextResponse.json({ error: parsedBody.error,
                ...(parsedBody.code ? { code: parsedBody.code } : {}) }, { status: parsedBody.status ?? 400 });
        }
        const expectedVersion = parseExpectedVersion(parsedBody.values.version);
        if (expectedVersion === null) {
            return NextResponse.json({ error: 'Version is required' }, { status: 400 });
        }
        const normalized = normalizeCheckupUpdateInput({
            deletedAt: parsedBody.values.deletedAt,
            deletionReason: parsedBody.values.deletionReason,
        });
        if (!normalized.ok) {
            return NextResponse.json({ error: normalized.error }, { status: 400 });
        }

        const existing = await dbServer.select({ id: checkups.id }).from(checkups)
            .where(and(eq(checkups.id, checkupId), eq(checkups.patientId, id)))
            .get();
        if (!existing) {
            return NextResponse.json({ error: 'Not found' }, { status: 404 });
        }

        const persistedSealedError = rejectUnsealedV1Write('checkups', parsedBody.clientValues);
        if (persistedSealedError) return persistedSealedError;
        const context = auditContextFromRequest(request, auditSession);
        const result = updateCheckupOperation({ request,
            patientId: id, checkupId: checkupId, expectedVersion, values: normalized.values, mode: 'v1',
            changedFields: ['deletedAt', 'deletionReason'],
            audit: { archiveGeneration: context.archiveGeneration, actorType: context.actorType, actorRef: context.actorRef,
                sourceSurface: context.sourceSurface, requestId: requestIdFromRequest(request),
                flags: [`auth:${context.authContext}`] },
        });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API DELETE /api/v1/patients/[id]/checkups/[checkupId] error', error);
        return NextResponse.json({ error: 'Failed to delete checkup' }, { status: 500 });
    }
}
