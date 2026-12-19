import { logServerError } from '@/lib/server-error-log';
import { NextResponse } from 'next/server';
import { requireLocalWebAdminSession } from '@/lib/security/local-web-admin-session';
import { confirmNetworkPairingIntent } from '@/lib/network-home-base-server';

export async function POST(request: Request, { params }: { params: Promise<{ intentId: string }> }) {
    try {
        const { intentId } = await params;
        const access = await requireLocalWebAdminSession(request, true);
        if (!access) return NextResponse.json({ error: 'Unauthorized' }, { status: 401 });
        const result = await confirmNetworkPairingIntent(intentId, access.generation);
        return NextResponse.json(result.value, { status: result.status, headers: { 'Cache-Control': 'no-store' } });
    } catch (error) {
        logServerError('API POST /api/v1/network/pairing-intents/[intentId]/confirm error', error);
        return NextResponse.json({ error: 'Failed to confirm pairing intent' }, { status: 500 });
    }
}
