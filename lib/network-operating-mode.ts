import type {
    NetworkCapabilitiesResponse,
    NetworkAiRuntimeSummary,
    NetworkIdentitySummary,
    NetworkNodeSummary,
    NetworkSessionSummary,
} from '@/lib/api/v1/types';

export type NetworkOverviewPayload = {
    node: NetworkNodeSummary;
    session: NetworkSessionSummary;
    aiRuntime: NetworkAiRuntimeSummary;
    identity: NetworkIdentitySummary;
    capabilities: NetworkCapabilitiesResponse['capabilities'];
    activationReason: 'default-local' | 'manual' | 'fallback-preview';
    lastContactAt: string | null;
    lastSyncAt: string | null;
};
