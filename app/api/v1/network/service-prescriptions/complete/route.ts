import { logServerError } from '@/lib/server-error-log';
import { readPrescriptionJsonObject } from '@/lib/prescription-json-body';
import { NextResponse } from 'next/server';
import {
    NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY,
    createCompleteNetworkServicePrescription,
} from '@/lib/service-prescription-write';
import { requireNetworkWriteContext } from '@/lib/network-write-context';

export async function POST(request: Request) {
    try {
        const resolved = await requireNetworkWriteContext(request, NETWORK_SERVICE_PRESCRIPTION_WRITE_CAPABILITY);
        if (!resolved.ok) return resolved.response;

        const parsedBody = await readPrescriptionJsonObject(request);
        if (!parsedBody.ok) return parsedBody.response;
        const body = parsedBody.body;
        const patientId = typeof body.patientId === 'string' ? body.patientId.trim() : '';
        if (!patientId) return NextResponse.json({ error: 'patientId is required' }, { status: 400 });

        const result = await createCompleteNetworkServicePrescription({ ...resolved.context, patientId }, body);
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        logServerError('API POST /api/v1/network/service-prescriptions/complete error', error);
        return NextResponse.json({ error: 'Failed to create service prescription' }, { status: 500 });
    }
}
