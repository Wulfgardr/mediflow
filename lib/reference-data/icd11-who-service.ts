export const ICD11_WHO_SEARCH_OPERATION = 'mediflow.reference_data.icd11.search.v1' as const;
export const ICD11_WHO_BINDING = Object.freeze({
    apiVersion: 'v2' as const, releaseId: '2026-01' as const, linearization: 'mms' as const,
    language: 'en' as const, queryMaxBytes: 160, resultLimit: 25, maxResponseBytes: 65_536,
    timeoutMs: 5_000, auditTimeoutMs: 1_000, cacheTtlMs: 86_400_000,
});

export type Icd11WhoSearchReceipt = Readonly<{
    schemaVersion: 'mediflow.reference-data.icd11-search-receipt.v1';
    operation: typeof ICD11_WHO_SEARCH_OPERATION; releaseId: typeof ICD11_WHO_BINDING.releaseId;
    language: typeof ICD11_WHO_BINDING.language; source: 'live' | 'cache'; resultCount: number;
    latencyMs: number; completedAt: string;
}>;
export type Icd11WhoSearchResult = Readonly<{
    entries: ReadonlyArray<Readonly<{ code: string; description: string; system: 'ICD-11' }>>;
    receipt: Icd11WhoSearchReceipt;
}>;

export type Icd11WhoServiceErrorCode = 'input_invalid' | 'runtime_state_invalid' | 'egress_disabled'
    | 'credential_unavailable' | 'offline_unavailable' | 'request_timeout' | 'request_cancelled'
    | 'upstream_unavailable' | 'response_invalid' | 'audit_unavailable' | 'service_disposed';
export class Icd11WhoServiceError extends Error {
    readonly code: Icd11WhoServiceErrorCode;
    constructor(code: Icd11WhoServiceErrorCode) {
        super(`ICD-11 WHO service rejected: ${code}`); this.name = 'Icd11WhoServiceError';
        this.code = code;
    }
}
