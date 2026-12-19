import { eventoOperatore, riferimento } from '@/lib/operator-audit';
import { statoArchivio } from '@/lib/operator-archive';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { logServerError } from '@/lib/server-error-log';
import { NextResponse } from 'next/server';
import {
    buildAuditWriteInputFromRequest, writeAuditEvent, listAuditEvents,
    summarizeAuditEvents,
    type AuditEventType,
    type AuditOutcome,
    type AuditSubjectType,
} from '@/lib/security/audit';
import {
    forbiddenResponse,
    requireSession,
    unauthorizedResponse,
} from '@/lib/security/server-auth';
/* @Codex */
import { isWebAdminSession } from '@/lib/security/server-auth-policy';

/* @Codex */
function parseLimit(value: string | null, fallback: number, max: number): number {
    if (!value) return fallback;
    const parsed = Number.parseInt(value, 10);
    if (Number.isNaN(parsed) || parsed <= 0) return fallback;
    return Math.min(parsed, max);
}

export async function GET(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (!isWebAdminSession(session)) return forbiddenResponse();

    try {
        const { searchParams } = new URL(request.url);
        const view = searchParams.get('view');
        if (view === 'archive') return NextResponse.json(statoArchivio());
        if (view === 'operator') {
            const rif = riferimento.safeParse(searchParams.get('rif'));
            if (!rif.success) return NextResponse.json({}, { status: 400 });
            const rows = await listAuditEvents({ eventType: 'operator.command', subjectRef: rif.data, limit: 200 });
            return NextResponse.json({ righe: rows.map(({ occurredAt, redactedMetadata }) => ({ data: occurredAt, ...redactedMetadata?.operatore })) });
        }
        const origin = searchParams.get('origin') ?? 'local';
        if (origin !== 'local' && origin !== 'imported' && origin !== 'unattested') return NextResponse.json({ error: 'Invalid audit origin' }, { status: 400 });
        const eventType = searchParams.get('eventType') as AuditEventType | null;
        const outcome = searchParams.get('outcome') as AuditOutcome | null;
        const subjectType = searchParams.get('subjectType') as AuditSubjectType | null;
        const actorRef = searchParams.get('actorRef')?.trim() || undefined;
        const limit = parseLimit(searchParams.get('limit'), view === 'summary' ? 200 : 50, 200);
        const days = view === 'summary' ? parseLimit(searchParams.get('days'), 30, 365) : null;
        const occurredAfter = days === null ? undefined : new Date(Date.now() - days * 86_400_000);
        const filters = { limit, eventType: eventType || undefined, outcome: outcome || undefined,
            subjectType: subjectType || undefined, actorRef, occurredAfter };
        const rows = await listAuditEvents({ ...filters, origin });
        if (view === 'summary') {
            const sample = (requested: 'imported' | 'unattested') => origin === requested ? rows
                : origin === 'local' ? listAuditEvents({ ...filters, origin: requested }) : [];
            const localRows = origin === 'local' ? rows : [];
            const importedSample = await sample('imported');
            const unattestedSample = await sample('unattested');
            return NextResponse.json({
                days,
                ...summarizeAuditEvents([...localRows, ...importedSample, ...unattestedSample], localRows.length >= limit),
                importedIsTruncated: importedSample.length >= limit,
                unattestedIsTruncated: unattestedSample.length >= limit,
            });
        }

        return NextResponse.json(rows);
    } catch (error) {
        logServerError('[MediFlow] Audit viewer failed', error);
        return NextResponse.json({ error: 'Failed to fetch audit events' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (!isWebAdminSession(session)) return forbiddenResponse();
    const denial = archiveWriteRequestDenial(request, session);
    if (denial) return denial;
    const parsed = eventoOperatore.safeParse(await request.json().catch(() => null));
    if (!parsed.success) return NextResponse.json({}, { status: 400 });
    const { rif, esito } = parsed.data;
    await writeAuditEvent(buildAuditWriteInputFromRequest(request, session, {
        eventType: 'operator.command', subjectType: 'session', subjectRef: rif, outcome: esito ? 'failure' : 'success',
        redactedMetadata: { operatore: parsed.data },
    }));
    return NextResponse.json({ ok: true });
}
