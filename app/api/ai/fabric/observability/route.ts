import { NextRequest, NextResponse } from 'next/server';
import { inArray } from 'drizzle-orm';
import { dbServer } from '@/lib/db-server';
import { settings } from '@/lib/schema';
import {
    DEFAULT_OLLAMA_BASE_URL,
    resolveOllamaBaseUrl,
} from '@/lib/ai-providers/base-url';
import {
    buildObservabilitySnapshot,
    observeHomeBaseConfiguration,
    observeLocalOllamaTags,
    observeVenue,
    type VenueObservation,
} from '@/lib/ai-providers/fabric/routing-observability';
import { functionModelPreferencesService } from '@/lib/ai-providers/fabric/function-model-preferences-production';
import { strictOllamaLoopbackBaseUrl } from '@/lib/ai-providers/ollama-locality';
import {
    NETWORK_MODE_KEY,
    normalizeNetworkOperatingMode,
} from '@/lib/network-contract';
import { logServerWarning } from '@/lib/server-error-log';
import { requireSessionOrLocalToken, unauthorizedResponse } from '@/lib/security/server-auth';

function enabledModels(): string[] {
    try {
        return functionModelPreferencesService.read().functions.filter(({ id, enabled }) => enabled && id !== 'treatment_reasoning')
            .map(({ options, defaultModelOptionId }) => options.find(({ modelOptionId }) => modelOptionId === defaultModelOptionId)?.label ?? '');
    } catch (error) { logServerWarning('Fabric observability: function models', error); return ['']; }
}

async function observeLocalProcess(rawBaseUrl: string): Promise<VenueObservation> {
    let baseUrl: string;
    try {
        baseUrl = strictOllamaLoopbackBaseUrl(rawBaseUrl);
    } catch {
        return observeVenue('local_process', 'offline', 'target_invalid');
    }

    try {
        const response = await fetch(`${baseUrl}/api/tags`, {
            method: 'GET',
            redirect: 'error',
            signal: AbortSignal.timeout(1_500),
        });
        return response.ok
            ? observeLocalOllamaTags(await response.json(), enabledModels())
            : observeVenue('local_process', 'offline', 'daemon_unreachable');
    } catch {
        return observeVenue('local_process', 'offline', 'daemon_unreachable');
    }
}

export async function GET(req: NextRequest) {
    const session = await requireSessionOrLocalToken(req);
    if (!session) return unauthorizedResponse();

    // Lettura server-side diretta delle impostazioni (pattern di
    // lib/network-ai-runtime.ts): il facade client di lib/db non e'
    // utilizzabile nel runtime Node delle route.
    const rows = await dbServer
        .select({ key: settings.key, value: settings.value })
        .from(settings)
        .where(inArray(settings.key, ['aiUrl', 'ollamaUrl', NETWORK_MODE_KEY]));
    const snapshot = new Map(rows.map((row) => [row.key, row.value]));
    const rawBaseUrl = resolveOllamaBaseUrl(
        snapshot.get('aiUrl'),
        snapshot.get('ollamaUrl'),
        DEFAULT_OLLAMA_BASE_URL,
    );
    const networkMode = snapshot.get(NETWORK_MODE_KEY);
    const localProcess = await observeLocalProcess(rawBaseUrl);
    const homeBase = observeHomeBaseConfiguration(normalizeNetworkOperatingMode(networkMode) === 'network-home-base');

    return NextResponse.json(buildObservabilitySnapshot([
        localProcess,
        homeBase,
        observeVenue('on_device', 'unknown', 'not_implemented'),
        observeVenue('cloud', 'offline', 'egress_profile_closed'),
    ]), { headers: { 'Cache-Control': 'no-store' } });
}
