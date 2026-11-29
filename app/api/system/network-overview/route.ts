/* @Codex */
import { logServerError } from '@/lib/server-error-log';
import { NextResponse } from 'next/server';
/* @Codex */
import { cookies } from 'next/headers';
/* @Codex */
import { requireSession, requireSessionOrLocalToken, unauthorizedResponse } from '@/lib/security/server-auth';
import { requireLocalApiToken } from '@/lib/security/local-api-auth';
import { hasAttestedLoopbackIngress } from '@/lib/security/loopback-ingress.mjs';
/* @Codex */
import {
    getNetworkAiRuntimeSummary,
    getNetworkCapabilities,
    getNetworkIdentitySummary,
    getNetworkNodeSummary,
    getNetworkOperatingMode,
    getNetworkPairingActivity,
    getNetworkSessionSummary,
} from '@/lib/network-home-base-server';

/* @Codex */
export async function GET(request: Request) {
    const launcherView = new URL(request.url).searchParams.get('view') === 'launcher';
    try {
        if (launcherView) {
            if (!hasAttestedLoopbackIngress(request)) return unauthorizedResponse();
            const denial = requireLocalApiToken(request);
            if (denial) return denial;
            const [operatingMode, activity] = await Promise.all([getNetworkOperatingMode(), getNetworkPairingActivity()]);
            return NextResponse.json({ operatingMode, ...activity }, { headers: { 'Cache-Control': 'no-store' } });
        }

        const session = await requireSessionOrLocalToken(request);
        if (!session) return unauthorizedResponse();
        const cookieStore = await cookies();
        const activeAmbulatoryId = cookieStore.get('ambulatory_id')?.value ?? null;
        const operatorSession = await requireSession();

        const [node, sessionSummary, capabilities, aiRuntime, identity, { lastContactAt }] = await Promise.all([
            getNetworkNodeSummary(),
            getNetworkSessionSummary(),
            getNetworkCapabilities(),
            getNetworkAiRuntimeSummary(),
            getNetworkIdentitySummary(operatorSession, activeAmbulatoryId),
            getNetworkPairingActivity(),
        ]);

        const activationReason = sessionSummary.operatingMode === 'network-home-base'
            ? 'manual'
            : 'default-local';

        return NextResponse.json({
            node,
            session: sessionSummary,
            aiRuntime,
            identity,
            capabilities: capabilities.capabilities,
            activationReason,
            lastContactAt,
            lastSyncAt: null,
        });
    } catch (error) {
        logServerError('API GET /api/system/network-overview error', error);
        return NextResponse.json({ error: 'Failed to load network overview' }, { status: 500 });
    }
}
