import { NextResponse } from 'next/server';
import { DICTATION_FAILURES, DictationError, dictationAudio, dictationAvailability, resumeDictation } from '@/lib/local-voice/dictation';
import { requireNetworkCapabilityContext } from '@/lib/network-write-context';
import { logServerError } from '@/lib/server-error-log';

export const runtime = 'nodejs';

const CAPABILITY = 'network.compute.visit-draft';
const NO_STORE = { 'Cache-Control': 'no-store' };

function refusal(error: unknown): NextResponse {
    if (!(error instanceof DictationError)) logServerError('API POST /api/v1/network/visit-dictation error', error);
    const code = error instanceof DictationError ? error.code : 'DICTATION_FAILED';
    const [status, message] = DICTATION_FAILURES[code];
    return NextResponse.json({ error: message, code }, { status, headers: NO_STORE });
}

export async function GET(request: Request) {
    const auth = await requireNetworkCapabilityContext(request, CAPABILITY);
    if (!auth.ok) return auth.response;
    return NextResponse.json({ availability: await dictationAvailability() }, { headers: NO_STORE });
}

export async function POST(request: Request) {
    const auth = await requireNetworkCapabilityContext(request, CAPABILITY);
    if (!auth.ok) return auth.response;
    try {
        const dictation = await resumeDictation(auth.context.pairedClient.clientId, await dictationAudio(request));
        const current = await requireNetworkCapabilityContext(request, CAPABILITY);
        return current.ok ? NextResponse.json(dictation, { headers: NO_STORE }) : current.response;
    } catch (error) {
        return refusal(error);
    }
}
