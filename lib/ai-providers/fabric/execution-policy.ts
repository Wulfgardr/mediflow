import type { FabricCapabilityDescriptor, FabricExecutionPolicy, FabricVenue } from './contract';

/** Policy locale e immutabile costruita dal descrittore canonico: nessun consenso, nessuna persistenza, nessun fallback. */
export function localExecutionPolicy(
    descriptor: FabricCapabilityDescriptor,
    requestId: string,
    allowedVenues: readonly FabricVenue[] = descriptor.venues,
): FabricExecutionPolicy {
    return Object.freeze({
        schemaVersion: 'mediflow.ai.execution-policy.v1',
        requestId,
        capability: descriptor.id,
        authorityPlane: 'clinical_application',
        operation: descriptor.operation,
        dataClass: descriptor.dataClass,
        allowedVenues,
        egressProfileId: descriptor.egressProfileId,
        consentRef: null,
        retention: 'not_persisted',
        review: descriptor.review,
        provenanceRequired: true,
        fallback: 'none',
    });
}
