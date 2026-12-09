import { rejectUnreadFieldWrite } from '@/lib/locked-field-read-proof';
import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { NextResponse } from 'next/server';
import { and, eq } from 'drizzle-orm';
import { dbServer } from '@/lib/db-server';
import { sissHandoffEvents } from '@/lib/schema';
import { ofActivePatient } from '@/lib/patient-lifecycle';
import { auditContextFromSession, listChangedFields, requestIdFromRequest,
    withAuditContextMetadata, writeAuditEventInTransaction } from '@/lib/security/audit';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { sissHandoffUpdateSchema, sissHandoffWritePreconditionSchema } from '@/lib/api-schemas/siss-handoffs';
import { parseApiBody } from '@/lib/api-schemas/parse';
import { readBoundedJsonBody } from '@/lib/bounded-request-body';
import { lombardyPackDenied, TERRITORIAL_PACK_DISABLED } from '@/lib/territorial-pack-production';
import { planSissHandoffOutcomeChange } from '@/lib/clinical-status-transitions';

// Local handoff notes and metadata; no documents or attachment payloads.
const SISS_HANDOFF_JSON_MAX_BYTES = 262_144;

type RouteContext = { params: Promise<{ id: string }> };

const OUTCOMES = new Set(['started', 'completed', 'blocked', 'cancelled']);

function parseDate(value: unknown): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const parsed = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function optionalText(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : undefined;
}

export async function PUT(request: Request, context: RouteContext) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const { id } = await context.params;

        const parsed = await readBoundedJsonBody(request, SISS_HANDOFF_JSON_MAX_BYTES, 'request-json');
        if (!parsed.ok) {
            return NextResponse.json({ error: parsed.status === 413 ? 'Richiesta troppo grande.' : 'Richiesta non valida.' },
                { status: parsed.status });
        }
        const rawBody = parsed.value;
        const parsedBody = parseApiBody(sissHandoffUpdateSchema, rawBody);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;
        const refused = rejectUnreadFieldWrite('siss_handoff_events', body, request, id);
        if (refused) return NextResponse.json(refused.value, { status: refused.status });
        const updateData: Partial<typeof sissHandoffEvents.$inferInsert> = { updatedAt: new Date() };
        const nullableTextFields = ['reason', 'nextAction', 'notes', 'correlationId'] as const;

        for (const field of nullableTextFields) {
            if (Object.prototype.hasOwnProperty.call(body, field)) {
                updateData[field] = optionalText(body[field]) as never;
            }
        }

        const startedAt = parseDate(body.startedAt);
        if (startedAt instanceof Date) updateData.startedAt = startedAt;
        const completedAt = parseDate(body.completedAt);
        if (completedAt instanceof Date || completedAt === null) updateData.completedAt = completedAt;

        const moduleLabel = optionalText(body.moduleLabel);
        if (Object.prototype.hasOwnProperty.call(body, 'moduleLabel')) {
            if (!moduleLabel) return NextResponse.json({ error: 'Module label cannot be empty' }, { status: 400 });
            updateData.moduleLabel = moduleLabel;
        }

        const action = optionalText(body.action);
        if (Object.prototype.hasOwnProperty.call(body, 'action')) {
            if (!action) return NextResponse.json({ error: 'Action cannot be empty' }, { status: 400 });
            updateData.action = action;
        }

        const outcome = optionalText(body.outcome);
        if (Object.prototype.hasOwnProperty.call(body, 'outcome')) {
            if (!outcome || !OUTCOMES.has(outcome)) return NextResponse.json({ error: 'Unsupported SISS handoff outcome' }, { status: 400 });
            updateData.outcome = outcome;
        }

        const auditContext = auditContextFromSession(session);
        const requestId = requestIdFromRequest(request);
        const result = dbServer.transaction((tx) => {
            if (lombardyPackDenied()) return { status: 403, value: TERRITORIAL_PACK_DISABLED } as const;
            const target = and(eq(sissHandoffEvents.id, id), eq(sissHandoffEvents.patientId, body.patientId),
                ofActivePatient(sissHandoffEvents.patientId));
            const existing = tx.select({ version: sissHandoffEvents.version, outcome: sissHandoffEvents.outcome,
                completedAt: sissHandoffEvents.completedAt }).from(sissHandoffEvents).where(target).get();
            if (!existing) return { status: 404, value: { error: 'SISS handoff not found' } } as const;
            if (existing.version !== body.version) {
                return { status: 409, value: { error: 'Il passaggio SISS è cambiato. Ricarica il diario prima di riprovare.' } } as const;
            }
            // WUL-800: esito e data di chiusura coerenti, prima di qualunque scrittura.
            const plan = planSissHandoffOutcomeChange({ outcome: existing.outcome, completedAt: existing.completedAt ?? null },
                { outcome: updateData.outcome, completedAt: updateData.completedAt }, updateData.updatedAt ?? new Date());
            if (!plan.ok) return plan.denial;
            if (plan.completedAt !== undefined) updateData.completedAt = plan.completedAt;
            const expected = and(target, eq(sissHandoffEvents.version, body.version));
            if (existing.version >= Number.MAX_SAFE_INTEGER) {
                return { status: 409, value: { error: 'SISS handoff version exhausted' } } as const;
            }
            const changed = tx.update(sissHandoffEvents).set({ ...updateData, version: existing.version + 1 }).where(expected).run();
            if (changed.changes !== 1) throw new Error('SISS handoff update did not modify exactly one row');
            writeAuditEventInTransaction(tx, {
                eventType: 'siss.handoff.updated',
                outcome: 'success',
                archiveGeneration: auditContext.archiveGeneration, actorType: auditContext.actorType,
                actorRef: auditContext.actorRef,
                subjectType: 'siss_handoff',
                subjectRef: id,
                sourceSurface: auditContext.sourceSurface,
                requestId,
                redactedMetadata: withAuditContextMetadata(auditContext, {
                    changedFields: [...new Set([...listChangedFields(body as Record<string, unknown>, ['patientId', 'version']),
                        ...(plan.completedAt !== undefined ? ['completedAt'] : [])])],
                }),
            });
            return { status: 200, value: { success: true, version: existing.version + 1 } } as const;
        }, { behavior: 'immediate' });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API PUT /siss-handoffs/[id] error', error);
        return NextResponse.json({ error: 'Failed to update SISS handoff' }, { status: 500 });
    }
}

export async function DELETE(request: Request, context: RouteContext) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const { id } = await context.params;

        const parsed = await readBoundedJsonBody(request, SISS_HANDOFF_JSON_MAX_BYTES, 'request-json');
        if (!parsed.ok) {
            return NextResponse.json({ error: parsed.status === 413 ? 'Richiesta troppo grande.' : 'Richiesta non valida.' },
                { status: parsed.status });
        }
        const parsedBody = parseApiBody(sissHandoffWritePreconditionSchema, parsed.value);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.data;

        const auditContext = auditContextFromSession(session);
        const requestId = requestIdFromRequest(request);
        const result = dbServer.transaction((tx) => {
            if (lombardyPackDenied()) return { status: 403, value: TERRITORIAL_PACK_DISABLED } as const;
            const target = and(eq(sissHandoffEvents.id, id), eq(sissHandoffEvents.patientId, body.patientId),
                ofActivePatient(sissHandoffEvents.patientId));
            const existing = tx.select({ version: sissHandoffEvents.version }).from(sissHandoffEvents)
                .where(target).get();
            if (!existing) return { status: 404, value: { error: 'SISS handoff not found' } } as const;
            if (existing.version !== body.version) {
                return { status: 409, value: { error: 'Il passaggio SISS è cambiato. Ricarica il diario prima di riprovare.' } } as const;
            }
            const expected = and(target, eq(sissHandoffEvents.version, body.version));
            const changed = tx.delete(sissHandoffEvents).where(expected).run();
            if (changed.changes !== 1) throw new Error('SISS handoff delete did not modify exactly one row');
            writeAuditEventInTransaction(tx, {
                eventType: 'siss.handoff.deleted',
                outcome: 'success',
                archiveGeneration: auditContext.archiveGeneration, actorType: auditContext.actorType,
                actorRef: auditContext.actorRef,
                subjectType: 'siss_handoff',
                subjectRef: id,
                sourceSurface: auditContext.sourceSurface,
                requestId,
                redactedMetadata: withAuditContextMetadata(auditContext, {}),
            });
            return { status: 200, value: { success: true } } as const;
        }, { behavior: 'immediate' });
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API DELETE /siss-handoffs/[id] error', error);
        return NextResponse.json({ error: 'Failed to delete SISS handoff' }, { status: 500 });
    }
}
