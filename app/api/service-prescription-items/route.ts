import { logServerError } from '@/lib/server-error-log';
import { archiveReplacementResponse } from '@/lib/api-error-response';
import { archiveWriteRequestDenial } from '@/lib/security/archive-write-request';
import { readPrescriptionJsonObject } from '@/lib/prescription-json-body';
import { NextResponse } from 'next/server';
import {
    createHostServicePrescriptionItem,
    listHostServicePrescriptionItems,
} from '@/lib/service-prescription-write';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';

export async function GET(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();

    try {
        const { searchParams } = new URL(request.url);
        const data = await listHostServicePrescriptionItems({
            patientId: searchParams.get('patientId')?.trim(),
            prescriptionId: searchParams.get('prescriptionId')?.trim(),
        });
        return NextResponse.json(data);
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API GET /service-prescription-items error', error);
        return NextResponse.json({ error: 'Failed to fetch service prescription items' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    const archiveDenial = archiveWriteRequestDenial(request, session);
    if (archiveDenial) return archiveDenial;

    try {
        const parsedBody = await readPrescriptionJsonObject(request);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;
        const result = await createHostServicePrescriptionItem({ request, session }, body);
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const replacement = archiveReplacementResponse(error);
        if (replacement) return replacement;
        logServerError('API POST /service-prescription-items error', error);
        return NextResponse.json({ error: 'Failed to create service prescription item' }, { status: 500 });
    }
}
