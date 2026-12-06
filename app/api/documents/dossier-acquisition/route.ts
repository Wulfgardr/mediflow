import { dossierAcquisitionWriter } from '@/lib/dossier-acquisition-production';
import { readBoundedJsonBody } from '@/lib/bounded-request-body';
import { dossierAcquisitionRequestSchema } from '@/lib/dossier-acquisition-protocol';
import { isLocalAttachmentExtractionRequest } from '@/lib/domain/documents/attachment-extraction-projection-transport';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { sessionMatchesArchive } from '@/lib/security/archive-session-generation';
import { auditContextFromSession, requestIdFromRequest } from '@/lib/security/audit';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { beginResourceUse, commitResourceUse, mintResourcePort, releaseResourcePort } from '@/lib/security/web-auth-lifecycle-owner-adapter';

export const runtime = 'nodejs';


const reply = (value: unknown, status = 200) =>
    Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (session.authChannel !== 'web' || !isLocalAttachmentExtractionRequest(request)) return reply({ status: 'denied' }, 403);
    const denial = archiveWriteRequestDenial(request, session);
    if (denial) return denial;
    const port = mintResourcePort(session);
    if (!port) return unauthorizedResponse();
    try {
        const assertCurrent = () => {
            const use = beginResourceUse(port);
            if (!use || !commitResourceUse(use) || !sessionMatchesArchive(session) || request.signal.aborted) {
                throw new Error('Dossier acquisition unavailable');
            }
        };
        assertCurrent();
        const body = await readBoundedJsonBody(request, 15 * 1024 * 1024);
        if (!body.ok) return reply({ status: 'denied' }, body.status);
        const parsed = dossierAcquisitionRequestSchema.safeParse(body.value);
        if (!parsed.success) return reply({ status: 'denied' }, 400);
        const context = auditContextFromSession(session);
        const host = { assertCurrent, sessionId: session.id, audit: {
            actorType: context.actorType, actorRef: context.actorRef, sourceSurface: 'web' as const,
            archiveGeneration: context.archiveGeneration, requestId: requestIdFromRequest(request), flags: [],
        } };
        const input = parsed.data;
        switch (input.action) {
            case 'prepare': return reply(await dossierAcquisitionWriter.prepare(host, input, request.signal));
            case 'commit': return reply({ receipt: dossierAcquisitionWriter.commit(host, input) });
            case 'load': return reply({ receipt: dossierAcquisitionWriter.load(host, input) });
            case 'withdraw': return reply({ receipt: dossierAcquisitionWriter.withdraw(host, input) });
        }
    } catch { return reply({ status: 'unavailable' }, 409); }
    finally { releaseResourcePort(port); }
}
