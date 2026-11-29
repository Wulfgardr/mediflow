import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { readAmbulatoryJsonObject } from '@/lib/ambulatory-json-body';
import { desc, eq, exists, getTableColumns } from 'drizzle-orm';
import { NextResponse } from 'next/server';
import { createAmbulatory } from '@/lib/ambulatory-write';
import { dbServer } from '@/lib/db-server';
import { ambulatories, patientsToAmbulatories } from '@/lib/schema';
import { requireSession, unauthorizedResponse, forbiddenResponse } from '@/lib/security/server-auth';
import { requireLocalWebAdminSession } from '@/lib/security/local-web-admin-session';

export async function GET(request: Request) {
    const membershipPresence = new URL(request.url).searchParams.get('membershipPresence') === '1';
    try {
        if (membershipPresence) {
            if (!await requireLocalWebAdminSession(request, false)) return forbiddenResponse();
            const hasPatients = exists(dbServer.select({ patientId: patientsToAmbulatories.patientId })
                .from(patientsToAmbulatories).where(eq(patientsToAmbulatories.ambulatoryId, ambulatories.id))).mapWith(Boolean);
            const rows = await dbServer.select({ ...getTableColumns(ambulatories), hasPatients })
                .from(ambulatories).orderBy(desc(ambulatories.createdAt));
            return NextResponse.json(rows, { headers: { 'Cache-Control': 'no-store' } });
        }
        if (!await requireSession()) return unauthorizedResponse();
        return NextResponse.json(await dbServer.select().from(ambulatories).orderBy(desc(ambulatories.createdAt)));
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API GET /ambulatories error', error);
        return NextResponse.json({ error: 'Failed to fetch ambulatories' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;
    try {
        const parsed = await readAmbulatoryJsonObject(request);
        if (!parsed.ok) return parsed.response;
        /* writer derives its required audit actor from this admitted session. */
        const result = createAmbulatory({ request, session }, parsed.body);
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API POST /ambulatories error', error);
        return NextResponse.json({ error: 'Failed to create ambulatory' }, { status: 500 });
    }
}
