import 'server-only';

import { eq } from 'drizzle-orm';
import { attachments } from '@/lib/schema';
import { hasActiveDossierAcquisition } from '@/lib/dossier-acquisition-journal';
import { reportWaitsClosedBy } from '@/lib/service-prescription-write';
import { NextResponse } from 'next/server';
import { dbServer } from '@/lib/db-server';
import { rejectUnreadFieldWrite } from '@/lib/locked-field-read-proof';
import { writeAttachmentWebAudit } from '@/lib/attachment-web-audit';

import { parseAttachmentContentCurrentnessPut } from '@/lib/api-schemas/attachments';
import { resolveMaxAttachmentBytes } from '@/lib/attachment-payload';
import {
    isAttachmentCurrentnessHostError,
    transitionAttachmentContentCurrentness,
} from '@/lib/attachment-currentness-host';
import { readBoundedJsonBody, utf8ByteLength } from '@/lib/bounded-request-body';
import { unauthorizedResponse } from '@/lib/security/server-auth';
import type { ServerSession } from '@/lib/security/server-session';

const INVALID_PAYLOAD = 'Invalid payload';
const dossierSourceInUse = { error: 'Risolvi le voci acquisite prima di sostituire il documento.', code: 'DOSSIER_SOURCE_IN_USE' };
const reportSourceInUse = { error: 'Questo documento ha chiuso un’attesa. Riapri prima l’attesa, poi sostituiscilo.', code: 'REPORT_SOURCE_IN_USE' };

function unavailableResponse() {
    return NextResponse.json({ error: 'Attachment update unavailable' }, { status: 503 });
}

function mapCurrentnessError(error: unknown) {
    if (!isAttachmentCurrentnessHostError(error)) return unavailableResponse();
    switch (error.code) {
        case 'input_invalid': return NextResponse.json({ error: INVALID_PAYLOAD }, { status: 400 });
        case 'attachment_missing': return NextResponse.json({ error: 'Not found' }, { status: 404 });
        case 'currentness_conflict': return NextResponse.json({ error: 'Attachment changed; reload and retry' }, { status: 409 });
        case 'currentness_overflow': return NextResponse.json({ error: 'Attachment currentness cannot advance' }, { status: 409 });
        case 'stored_state_invalid':
        case 'storage_unavailable': return unavailableResponse();
        default: return error.code satisfies never;
    }
}

/** Session-injected adapter used by the App Route and synthetic boundary tests. */
export async function putAttachmentContent(
    request: Request,
    id: string,
    session: ServerSession | null,
): Promise<Response> {
    if (!session) return unauthorizedResponse();

    const maxBytes = resolveMaxAttachmentBytes();
    const body = await readBoundedJsonBody(request, maxBytes);
    if (!body.ok) return NextResponse.json({ error: body.status === 413 ? 'Attachment payload too large' : INVALID_PAYLOAD }, { status: body.status });
    const parsed = parseAttachmentContentCurrentnessPut(body.value);
    if (!parsed) return NextResponse.json({ error: INVALID_PAYLOAD }, { status: 400 });
    if (utf8ByteLength(parsed.replacement) > maxBytes) {
        return NextResponse.json({ error: 'Attachment payload too large' }, { status: 413 });
    }
    const refused = rejectUnreadFieldWrite('attachments', { data: parsed.replacement }, request, id);
    if (refused) return NextResponse.json(refused.value, { status: refused.status });

    try {
        const outcome = dbServer.transaction((tx) => {
            const source = tx.select({ patientId: attachments.patientId }).from(attachments).where(eq(attachments.id, id)).get();
            if (source && hasActiveDossierAcquisition(tx, source.patientId, id)) return dossierSourceInUse;
            if (source && reportWaitsClosedBy(tx, { id, patientId: source.patientId }).length) return reportSourceInUse;
            const updated = transitionAttachmentContentCurrentness(id, parsed.expected, parsed.replacement);
            writeAttachmentWebAudit(tx, request, session, 'attachment.updated', id,
                { changedFields: ['data'], resourceVersion: updated.revision });
            return Object.freeze({ outcome: 'replaced', currentness: updated });
        }, { behavior: 'immediate' });
        return NextResponse.json(outcome, { status: 'code' in outcome ? 409 : 200 });
    } catch (error) {
        return mapCurrentnessError(error);
    }
}
