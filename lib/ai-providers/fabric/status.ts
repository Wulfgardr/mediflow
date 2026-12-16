import { isEgressGateOpen } from '../../ai-egress-gate';
import { FABRIC_SCHEMA_VERSION } from './contract';
import { FABRIC_STATUS_CAPABILITIES } from './catalog';
import {
    buildProviderDisclosureSnapshot,
    type ProviderDisclosureSnapshot,
    type ProviderDisclosureSources,
} from './provider-disclosure';

export type FabricStatusSnapshot = Readonly<{
    schemaVersion: 'mediflow.ai.fabric-status.v1';
    contractVersion: typeof FABRIC_SCHEMA_VERSION;
    egressGateOpen: boolean;
    readinessNote: 'available_unqualified';
    providerDisclosure: ProviderDisclosureSnapshot;
    capabilities: typeof FABRIC_STATUS_CAPABILITIES;
}>;

const UNOBSERVED_PROVIDER_SOURCES: ProviderDisclosureSources = Object.freeze({
    ollama: () => Object.freeze({ status: 'denied', reason: 'unavailable' }),
});

export function buildFabricStatusSnapshot(
    providerSources: ProviderDisclosureSources = UNOBSERVED_PROVIDER_SOURCES,
): FabricStatusSnapshot {
    return Object.freeze({
        schemaVersion: 'mediflow.ai.fabric-status.v1',
        contractVersion: FABRIC_SCHEMA_VERSION,
        egressGateOpen: isEgressGateOpen(),
        readinessNote: 'available_unqualified',
        providerDisclosure: buildProviderDisclosureSnapshot(providerSources),
        capabilities: FABRIC_STATUS_CAPABILITIES,
    });
}
