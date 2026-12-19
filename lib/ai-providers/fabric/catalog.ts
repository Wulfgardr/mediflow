/* @Codex */
import {
    EGRESS_PROFILES,
    FabricPolicyError,
    type FabricCapabilityDescriptor,
    type FabricCapabilityId,
} from './contract';
import { DETERMINISTIC_CAPABILITY_DESCRIPTORS } from './deterministic-catalog';
import { GENERATIVE_CAPABILITY_DESCRIPTORS } from './generative-catalog';

export const FABRIC_CAPABILITY_DESCRIPTORS: Readonly<
    Record<FabricCapabilityId, FabricCapabilityDescriptor>
> = Object.freeze({
    ...GENERATIVE_CAPABILITY_DESCRIPTORS,
    ...DETERMINISTIC_CAPABILITY_DESCRIPTORS,
});

export function getFabricCapabilityDescriptor(id: string): FabricCapabilityDescriptor {
    if (!Object.hasOwn(FABRIC_CAPABILITY_DESCRIPTORS, id)) {
        throw new FabricPolicyError('capability_unknown');
    }
    return FABRIC_CAPABILITY_DESCRIPTORS[id as FabricCapabilityId];
}

export const FABRIC_STATUS_CAPABILITIES = Object.freeze(Object.values(FABRIC_CAPABILITY_DESCRIPTORS)
    .sort((a, b) => a.id.localeCompare(b.id))
    .map(({ id, class: kind, operation, review, availabilityDisposition, venues, egressProfileId, killSwitch, contractSchema }) => {
        const profile = EGRESS_PROFILES[egressProfileId];
        return Object.freeze({
            id, class: kind, operation, review, availabilityDisposition, venues: Object.freeze([...venues]),
            egressProfile: Object.freeze({ id: profile.id, version: profile.version, egress: profile.egress }),
            killSwitch, contractSchema,
        });
    }));
