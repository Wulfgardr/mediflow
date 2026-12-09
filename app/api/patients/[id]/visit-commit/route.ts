import { cookies } from 'next/headers';
import { readBoundedJsonBody } from '@/lib/bounded-request-body';
import { apiInternalError } from '@/lib/api-error-response';
import { requireSession } from '@/lib/security/server-auth';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { isTrustedWebMutationRequest } from '@/lib/security/request-transport';
import { webPatientDocumentScope } from '@/lib/web-patient-document-production';
import { visitCommitSchema } from '@/lib/visit-commit-contract';
import { commitVisit, VisitCommitDenied } from '@/lib/visit-commit';
import { rejectUnreadFieldWrite } from '@/lib/locked-field-read-proof';

export const runtime = 'nodejs';
const reply = (value: unknown, status: number) => Response.json(value, { status, headers: { 'Cache-Control': 'no-store' } });

export async function POST(request: Request, context: { params: Promise<{ id: string }> }): Promise<Response> {
    try {
        const session = await requireSession();
        if (!session) throw VisitCommitDenied.unauthenticated();
        if (session.role !== 'admin' || session.authChannel !== 'web' || !isTrustedWebMutationRequest(request)) {
            return reply({ code: 'VISIT_FORBIDDEN' }, 403);
        }
        const denial = archiveWriteRequestDenial(request, session);
        if (denial) return denial;
        const { id } = await context.params;
        const read = await readBoundedJsonBody(request, 4_194_304, 'strict', {
            signal: AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]), deadline: performance.now() + 15_000, sensitive: true,
        });
        if (!read.ok) return reply({ code: 'VISIT_INPUT_INVALID' }, read.status);
        const body = visitCommitSchema.safeParse(read.value);
        if (!body.success) return reply({ code: 'VISIT_INPUT_INVALID' }, 400);
        const cookie = (await cookies()).get('ambulatory_id')?.value;
        const current = await requireSession();
        if (!current) throw VisitCommitDenied.unauthenticated();
        if (current.id !== session.id || current.role !== 'admin' || current.authChannel !== 'web' || current.userId !== session.userId || request.signal.aborted) {
            return reply({ code: 'VISIT_FORBIDDEN' }, 403);
        }
        const ambulatoryId = webPatientDocumentScope(cookie);
        if (!ambulatoryId) return reply({ code: 'PATIENT_NOT_FOUND' }, 404);
        const archiveGeneration = request.headers.get('x-mediflow-archive-generation');
        if (!archiveGeneration) return reply({ code: 'ARCHIVE_REPLACED' }, 409);
        const unread = rejectUnreadFieldWrite('patients', body.data.profile, request, id);
        if (unread) return reply(unread.value, unread.status);
        const receipt = commitVisit(body.data, id, { actorRef: current.userId, expiresAt: current.expiresAt, ambulatoryId, archiveGeneration });
        return reply(receipt, 200);
    } catch (error) {
        if (error instanceof VisitCommitDenied) return reply(error.value, error.status);
        return apiInternalError('POST visit-commit', error);
    }
}
