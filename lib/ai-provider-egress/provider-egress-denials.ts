export const PROVIDER_EGRESS_DENIALS = [
    'preparation_invalid', 'settings_unavailable', 'function_disabled', 'controller_declaration_missing', 'model_unqualified',
    'credential_missing', 'configuration_incomplete', 'redaction_evidence_denied', 'redaction_evidence_changed', 'consent_missing', 'consent_expired',
    'consent_mismatch', 'consent_used', 'payload_changed', 'settings_changed', 'audit_unavailable',
] as const;
export type ProviderEgressDenial = typeof PROVIDER_EGRESS_DENIALS[number];
