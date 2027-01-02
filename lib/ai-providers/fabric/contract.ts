import type { AIProvider } from '../provider';
import type { ProviderSelectionReceipt } from '../registry';

/**
 * Contratto Intelligence Fabric v1 (ADR 0089, WUL-522): routing per capability e mai per brand, venue esplicita in
 * ogni ricevuta, egress solo tramite profili versionati con gate runtime chiuso, nessun fallback implicito e piano
 * engineering_operator fuori dalla fabric clinica (ADR 0077, 0086, 0088). Qui vivono solo tipi e costanti congelate.
 */
export const FABRIC_SCHEMA_VERSION = 'mediflow.ai.fabric.v1' as const;

export const GENERATIVE_CAPABILITY_IDS = Object.freeze([
    'patient_insight',
    'smart_import',
    'document_synthesis',
    'ocr',
    'treatment_reasoning',
    'dossier_step_entries',
    'patient_summary_synthesis',
] as const);

export const DETERMINISTIC_CAPABILITY_IDS = Object.freeze([
    'icd_lookup',
    'aifa_drug_search',
    'service_prescription_matching',
    'evidence_absorption',
    'patient_open_loops',
    'fhir_export',
    'document_classification',
    'document_identity_resolution',
    'pii_redaction_layer1',
    'fse_document_validation',
    'observation_range_classification',
] as const);

export type GenerativeCapabilityId = typeof GENERATIVE_CAPABILITY_IDS[number];
export type DeterministicCapabilityId = typeof DETERMINISTIC_CAPABILITY_IDS[number];
export type FabricCapabilityId = GenerativeCapabilityId | DeterministicCapabilityId;

export type CapabilityClass = 'generative' | 'deterministic';

export type FabricOperation =
    | 'extraction'
    | 'ocr'
    | 'reasoning'
    | 'synthesis'
    | 'classification'
    | 'lookup'
    | 'matching'
    | 'validation'
    | 'projection'
    | 'export'
    | 'redaction';

export type FabricDataClass =
    | 'clinical'
    | 'administrative'
    | 'model_metadata'
    | 'synthetic_fixture';

export type FabricReviewPolicy = 'review_first' | 'informational';

export type FabricAvailabilityDisposition =
    | 'available'
    | 'proposal_only'
    | 'manual_only'
    | 'unavailable';

export const FABRIC_VENUES = Object.freeze(['local_process', 'home_base', 'on_device', 'cloud'] as const);
export type FabricVenue = typeof FABRIC_VENUES[number];

export const VENUE_OBSERVATION_STATES = ['available', 'degraded', 'offline', 'unknown'] as const;
export type VenueObservationState = typeof VENUE_OBSERVATION_STATES[number];

export const EGRESS_PROFILE_VERSION = 'mediflow.ai.egress-profile.v1' as const;

export type EgressProfileId = 'local_only' | 'cloud_authorized_redacted';

export type EgressRequirement =
    | 'redaction_lane_promoted'
    | 'explicit_consent'
    | 'retention_declared'
    | 'provider_authorized';

export interface EgressProfile {
    readonly id: EgressProfileId;
    readonly version: typeof EGRESS_PROFILE_VERSION;
    readonly egress: 'none' | 'redacted_explicit_consent';
    readonly requires: readonly EgressRequirement[];
}

/** cloud_authorized_redacted elenca requisiti che oggi nessun runtime soddisfa: rende esplicito il percorso senza aprirlo. */
export const EGRESS_PROFILES: Readonly<Record<EgressProfileId, EgressProfile>> = Object.freeze({
    local_only: Object.freeze({
        id: 'local_only',
        version: EGRESS_PROFILE_VERSION,
        egress: 'none',
        requires: Object.freeze([]) as readonly EgressRequirement[],
    }),
    cloud_authorized_redacted: Object.freeze({
        id: 'cloud_authorized_redacted',
        version: EGRESS_PROFILE_VERSION,
        egress: 'redacted_explicit_consent',
        requires: Object.freeze([
            'redaction_lane_promoted',
            'explicit_consent',
            'retention_declared',
            'provider_authorized',
        ]) as readonly EgressRequirement[],
    }),
});

export type CredentialClass =
    | 'local_model'
    | 'consumer_login'
    | 'subscription'
    | 'api_key'
    | 'oauth';

export interface FabricCapabilityDescriptor {
    readonly id: FabricCapabilityId;
    readonly class: CapabilityClass;
    readonly operation: FabricOperation;
    readonly authorityPlane: 'clinical_application';
    readonly dataClass: FabricDataClass;
    readonly venues: readonly FabricVenue[];
    readonly egressProfileId: EgressProfileId;
    readonly review: FabricReviewPolicy;
    readonly availabilityDisposition: FabricAvailabilityDisposition;
    readonly killSwitch: string | null;
    readonly contractSchema: string | null;
    readonly entryPoint: string | null;
}

export interface FabricExecutionPolicy {
    readonly schemaVersion: 'mediflow.ai.execution-policy.v1';
    readonly requestId: string;
    readonly capability: FabricCapabilityId;
    readonly authorityPlane: 'clinical_application';
    readonly operation: FabricOperation;
    readonly dataClass: FabricDataClass;
    readonly allowedVenues: readonly FabricVenue[];
    readonly egressProfileId: EgressProfileId;
    readonly consentRef: string | null;
    readonly retention: 'not_persisted' | 'local_only';
    readonly review: FabricReviewPolicy;
    readonly provenanceRequired: true;
    readonly fallback: 'none';
}

export type FabricProviderRef = AIProvider | 'in_house';

export interface FabricResolutionReceipt {
    readonly schemaVersion: 'mediflow.ai.fabric-resolution.v1';
    readonly capability: FabricCapabilityId;
    readonly class: CapabilityClass;
    readonly venue: FabricVenue;
    readonly egressProfile: Readonly<Pick<EgressProfile, 'id' | 'version' | 'egress'>>;
    readonly provider: FabricProviderRef;
    readonly model: string | null;
    readonly providerReceipt: ProviderSelectionReceipt | null;
    readonly fallbackCount: 0;
}

/** Vocabolario chiuso dei passi di preprocessing dichiarabili in provenienza: solo etichette, mai contenuto clinico. */
export const FABRIC_PREPROCESSING_LABELS = Object.freeze([
    'layer1_redaction',
    'context_minimization',
    'ocr_normalization',
    'normalize_dates',
    'envelope_validation',
] as const);

export type FabricPreprocessingLabel = typeof FABRIC_PREPROCESSING_LABELS[number];

export const FABRIC_PREPROCESSING_LABEL_PATTERN = /^[a-z][a-z0-9_]{0,63}$/;

export interface FabricProvenanceRecord {
    readonly schemaVersion: 'mediflow.ai.fabric-provenance.v1';
    readonly capability: FabricCapabilityId;
    readonly venue: FabricVenue;
    readonly provider: FabricProviderRef;
    readonly model: string | null;
    readonly preprocessing: readonly FabricPreprocessingLabel[];
    readonly receipt: FabricResolutionReceipt;
}

export type FabricPolicyErrorCode =
    | 'capability_unknown'
    | 'class_mismatch'
    | 'venue_not_allowed'
    | 'egress_profile_unknown'
    | 'egress_profile_unsatisfied'
    | 'cloud_not_authorized'
    | 'provenance_label_invalid'
    | 'policy_invalid';

export class FabricPolicyError extends Error {
    constructor(public readonly code: FabricPolicyErrorCode) {
        super(`Fabric resolution rejected: ${code}`);
        this.name = 'FabricPolicyError';
    }
}
