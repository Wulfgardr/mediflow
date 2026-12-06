export type QualifiedCloudProvider = 'openai' | 'anthropic';
export type QualifiedCloudOperation = 'document_synthesis' | 'dossier_step_entries';
export type QualifiedCloudDataUse = 'synthetic_nonclinical' | 'redacted_clinical';

export type QualifiedProviderModel = Readonly<{
    providerId: QualifiedCloudProvider;
    operation: QualifiedCloudOperation;
    model: string;
    dataUses: readonly QualifiedCloudDataUse[];
    maxOutputTokens: number | null;
    effort: 'low' | 'medium' | 'high' | null;
    structuredOutput: boolean;
    timeoutMs: number;
    qualification: Readonly<{ documentedOn: string; source: string; measure: string | null }>;
}>;

const row = (value: QualifiedProviderModel): QualifiedProviderModel => Object.freeze({
    ...value, dataUses: Object.freeze([...value.dataUses]), qualification: Object.freeze({ ...value.qualification }),
});

/** A cloud model is usable for an operation only through one of these rows. */
export const QUALIFIED_PROVIDER_MODELS: readonly QualifiedProviderModel[] = Object.freeze([
    row({ providerId: 'openai', operation: 'document_synthesis', model: 'gpt-5.4-mini', dataUses: ['synthetic_nonclinical'],
        maxOutputTokens: null, effort: null, structuredOutput: false, timeoutMs: 15_000,
        qualification: { documentedOn: '2026-06-01', source: 'docs/adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md', measure: null } }),
    row({ providerId: 'anthropic', operation: 'document_synthesis', model: 'claude-sonnet-4-6', dataUses: ['synthetic_nonclinical'],
        maxOutputTokens: 1_024, effort: null, structuredOutput: false, timeoutMs: 15_000,
        qualification: { documentedOn: '2026-06-01', source: 'docs/adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md', measure: null } }),
    row({ providerId: 'openai', operation: 'dossier_step_entries', model: 'gpt-6.2-astra',
        dataUses: ['synthetic_nonclinical', 'redacted_clinical'], maxOutputTokens: 16_000, effort: null, structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'OpenAI API docs, models', measure: null } }),
    row({ providerId: 'anthropic', operation: 'dossier_step_entries', model: 'claude-opus-5-5',
        dataUses: ['synthetic_nonclinical', 'redacted_clinical'], maxOutputTokens: 16_000, effort: 'medium', structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'Claude API docs, models overview', measure: null } }),
]);

export function qualifiedProviderModel(providerId: unknown, operation: unknown, model: unknown, dataUse?: unknown): QualifiedProviderModel | null {
    return QUALIFIED_PROVIDER_MODELS.find((candidate) => candidate.providerId === providerId && candidate.operation === operation
        && candidate.model === model && (dataUse === undefined || (candidate.dataUses as readonly unknown[]).includes(dataUse))) ?? null;
}

export function qualifiedOperationModel(providerId: QualifiedCloudProvider, operation: QualifiedCloudOperation): QualifiedProviderModel | null {
    const rows = QUALIFIED_PROVIDER_MODELS.filter((candidate) => candidate.providerId === providerId && candidate.operation === operation);
    return rows.length === 1 ? rows[0] : null;
}

export const CLOUD_DATA_USE_PROFILES = Object.freeze({
    synthetic_nonclinical: Object.freeze({ egressProfileRef: 'egress.synthetic.v1', retentionProfileRef: 'retention.standard.v1',
        dataUseProfileRef: 'data-use.synthetic-nonclinical.v1' }),
    redacted_clinical: Object.freeze({ egressProfileRef: 'egress.redacted-clinical.v1', retentionProfileRef: 'retention.controller-declared.v1',
        dataUseProfileRef: 'data-use.redacted-clinical.v1' }),
} satisfies Record<QualifiedCloudDataUse, Readonly<Record<string, string>>>);
