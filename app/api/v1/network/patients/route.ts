import { logServerError } from '@/lib/server-error-log';
import { readPatientJsonObject } from '@/lib/patient-json-object';
import { jsonBodyTooLargeResponse } from '@/lib/native-network-json-body';
import { NextResponse } from 'next/server';
import {
    authenticateNetworkPairedClient,
} from '@/lib/network-home-base-server';
import {
    createNetworkScopedPatient,
    NETWORK_PATIENT_LIFECYCLE_CAPABILITY,
} from '@/lib/network-patient-lifecycle';
import { listNetworkScopedPatients } from '@/lib/network-patient-read';
import { computeNetworkCollectionRevisions, computeNetworkPatientDataRevision, NETWORK_COLLECTION_REVISIONS_VIEW,
    NETWORK_PATIENT_DATA_REVISION_VIEW, isNetworkPatientDataRevisionPatientId } from '@/lib/network-patient-data-revision';
import { getNetworkModeGateResponse, requireNetworkCapabilityContext, resolveNetworkScope } from '@/lib/network-write-context';
import { forbiddenResponse, unauthorizedResponse } from '@/lib/security/server-auth';
import { requireAccountSession } from '@/lib/security/paired-native-session';

export async function GET(request: Request) {
    const pairedClient = await authenticateNetworkPairedClient(request);
    if (!pairedClient) return unauthorizedResponse();

    // WUL-307: paired-client tokens are inert while home-base mode is off.
    const modeGateResponse = await getNetworkModeGateResponse();
    if (modeGateResponse) return modeGateResponse;

    if (!pairedClient.grantedCapabilities.includes('network.replica.readonly-patients')) {
        return forbiddenResponse();
    }

    const searchParams = new URL(request.url).searchParams;
    const view = searchParams.get('view');
    const patientId = searchParams.get('patientId');
    if (view === NETWORK_PATIENT_DATA_REVISION_VIEW && !isNetworkPatientDataRevisionPatientId(patientId)) {
        return NextResponse.json({ error: 'Richiesta non valida.' }, { status: 400 });
    }
    const includeDeleted = searchParams.get('includeDeleted') === 'true';
    const includeDiagnoses = searchParams.get('include') === 'diagnoses';
    if (includeDeleted && !pairedClient.grantedCapabilities.includes(NETWORK_PATIENT_LIFECYCLE_CAPABILITY)) {
        return forbiddenResponse();
    }

    const session = await requireAccountSession(request);
    if (!session) return unauthorizedResponse();

    try {
        const scopeAmbulatoryId = await resolveNetworkScope(session, request);
        if (!scopeAmbulatoryId) {
            return NextResponse.json({ error: 'Network scope unavailable' }, { status: 403 });
        }

        const revisionInput = { scopeAmbulatoryId, grantedCapabilities: pairedClient.grantedCapabilities,
            principal: { userId: session.userId, clientId: pairedClient.clientId } };
        const privateResponse = { headers: { 'Cache-Control': 'private, no-store' } };
        if (view === NETWORK_COLLECTION_REVISIONS_VIEW) {
            return NextResponse.json({ collectionRevisions: computeNetworkCollectionRevisions(revisionInput) }, privateResponse);
        }
        if (view === NETWORK_PATIENT_DATA_REVISION_VIEW) {
            return NextResponse.json({ dataRevision: computeNetworkPatientDataRevision({ ...revisionInput, patientId }) }, privateResponse);
        }

        const result = await listNetworkScopedPatients(scopeAmbulatoryId, { includeDeleted, includeDiagnoses });
        return NextResponse.json(result);
    } catch (error) {
        logServerError('API GET /api/v1/network/patients error', error);
        return NextResponse.json({ error: 'Failed to fetch patients' }, { status: 500 });
    }
}

export async function POST(request: Request) {
    try {
        const resolved = await requireNetworkCapabilityContext(request, NETWORK_PATIENT_LIFECYCLE_CAPABILITY);
        if (!resolved.ok) return resolved.response;

        const parsed = await readPatientJsonObject(request);
        if (!parsed.ok) return NextResponse.json({ error: parsed.error, ...('code' in parsed ? { code: parsed.code } : {}) }, { status: parsed.status });
        const body = parsed.body;
        const result = await createNetworkScopedPatient(resolved.context, body);
        return NextResponse.json(result.value, { status: result.status });
    } catch (error) {
        const sizeError = jsonBodyTooLargeResponse(error);
        if (sizeError) return sizeError;
        logServerError('API POST /api/v1/network/patients error', error);
        return NextResponse.json({ error: 'Failed to create patient' }, { status: 500 });
    }
}
