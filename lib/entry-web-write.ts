import { NextResponse } from 'next/server';
import { archiveReplacementResponse } from './api-error-response';
import { auditContextFromSession, requestIdFromRequest, type RequiredAuditContext } from './security/audit';
import type { ServerSession } from './security/server-session';
import { logServerError } from './server-error-log';

export function entryWebAudit(request: Request, session: ServerSession): RequiredAuditContext {
    const { archiveGeneration, actorType, actorRef, sourceSurface, authContext } = auditContextFromSession(session);
    return { archiveGeneration, actorType, actorRef, sourceSurface, requestId: requestIdFromRequest(request), flags: [`auth:${authContext}`] };
}

export function entryWriteFailure(scope: string, error: unknown, message: string): NextResponse {
    const replacement = archiveReplacementResponse(error);
    if (replacement) return replacement;
    logServerError(scope, error);
    return NextResponse.json({ error: message }, { status: 500 });
}
