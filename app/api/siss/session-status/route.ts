import { logServerError } from '@/lib/server-error-log';
import { NextResponse } from 'next/server';
import { requireSession, unauthorizedResponse } from '@/lib/security/server-auth';
import { readSissSessionStatusFromAtlasHistory } from '@/lib/siss-session-observer';
import { lombardyPackDenied, TERRITORIAL_PACK_DISABLED } from '@/lib/territorial-pack-production';

export async function GET() {
    const session = await requireSession();
    if (!session) return unauthorizedResponse();
    if (lombardyPackDenied()) return NextResponse.json(TERRITORIAL_PACK_DISABLED, { status: 403 });

    try {
        const status = readSissSessionStatusFromAtlasHistory();
        return NextResponse.json(status);
    } catch (error) {
        logServerError('API GET /api/siss/session-status error', error);
        return NextResponse.json({ error: 'Failed to inspect local SISS session state' }, { status: 500 });
    }
}
