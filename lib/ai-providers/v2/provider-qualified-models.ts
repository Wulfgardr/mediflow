export type QualifiedCloudProvider = 'openai' | 'anthropic';
export type QualifiedCloudOperation = 'document_synthesis' | 'dossier_step_entries';
export type QualifiedCloudDataUse = 'synthetic_nonclinical' | 'redacted_clinical';

export type ProviderModelMeasure = Readonly<{
    bench: string;
    measuredOn: string;
    totalFacts: number;
    completeFacts: number;
    wrongWithoutDoubt: number;
    readableNames: number;
}>;
export type ClinicalAdmissionThreshold = Readonly<{
    bench: string;
    totalFacts: number;
    minCompleteFacts: number;
    maxWrongWithoutDoubt: number;
    maxReadableNames: number;
}>;

/** Clinical text reaches a cloud model only through a row whose measure on this bench passes this threshold. */
export const CLINICAL_ADMISSION_THRESHOLDS: Readonly<Record<QualifiedCloudOperation, ClinicalAdmissionThreshold | null>> = Object.freeze({
    document_synthesis: null,
    dossier_step_entries: Object.freeze({ bench: 'dossier-step-entries.banco-v1', totalFacts: 210, minCompleteFacts: 157,
        maxWrongWithoutDoubt: 0, maxReadableNames: 0 }),
});

type RowCommon = Readonly<{
    providerId: QualifiedCloudProvider;
    operation: QualifiedCloudOperation;
    model: string;
    maxOutputTokens: number | null;
    effort: 'low' | 'medium' | 'high' | null;
    structuredOutput: boolean;
    timeoutMs: number;
}>;
export type DeclaredProviderModel = RowCommon & (
    | Readonly<{ dataUses: readonly ['synthetic_nonclinical']; qualification: Readonly<{ documentedOn: string; source: string; measure: null }> }>
    | Readonly<{ dataUses: readonly ['synthetic_nonclinical', 'redacted_clinical']; qualification: Readonly<{ documentedOn: string; source: string; measure: ProviderModelMeasure }> }>
);
export type QualifiedProviderModel = RowCommon & Readonly<{
    dataUses: readonly QualifiedCloudDataUse[];
    qualification: Readonly<{ documentedOn: string; source: string; measure: ProviderModelMeasure | null }>;
}>;

const ISO_DAY = /^\d{4}-\d{2}-\d{2}$/u;
const count = (value: unknown, maximum: number) => Number.isSafeInteger(value) && (value as number) >= 0 && (value as number) <= maximum;
function calendarDay(value: unknown): boolean {
    if (typeof value !== 'string' || !ISO_DAY.test(value)) return false;
    const time = Date.parse(`${value}T00:00:00.000Z`);
    return Number.isFinite(time) && new Date(time).toISOString().slice(0, 10) === value;
}

export function measurePassesThreshold(measure: ProviderModelMeasure | null, threshold: ClinicalAdmissionThreshold | null): boolean {
    if (!measure || !threshold) return false;
    return measure.bench === threshold.bench && calendarDay(measure.measuredOn) && measure.totalFacts === threshold.totalFacts
        && count(measure.completeFacts, measure.totalFacts) && count(measure.wrongWithoutDoubt, measure.totalFacts)
        && count(measure.readableNames, Number.MAX_SAFE_INTEGER)
        && measure.completeFacts >= threshold.minCompleteFacts && measure.wrongWithoutDoubt <= threshold.maxWrongWithoutDoubt
        && measure.readableNames <= threshold.maxReadableNames;
}

export function qualifyProviderModels(declared: readonly DeclaredProviderModel[]): readonly QualifiedProviderModel[] {
    return Object.freeze(declared.map((value) => {
        const clinical = measurePassesThreshold(value.qualification.measure, CLINICAL_ADMISSION_THRESHOLDS[value.operation]);
        const dataUses: QualifiedCloudDataUse[] = (value.dataUses as readonly QualifiedCloudDataUse[])
            .filter((use) => use === 'synthetic_nonclinical' || (use === 'redacted_clinical' && clinical));
        return Object.freeze({ ...value, dataUses: Object.freeze(dataUses), qualification: Object.freeze({ ...value.qualification }) });
    }));
}

/** A cloud model is usable for an operation only through one of these rows. */
export const QUALIFIED_PROVIDER_MODELS: readonly QualifiedProviderModel[] = qualifyProviderModels([
    { providerId: 'openai', operation: 'document_synthesis', model: 'gpt-5.4-mini', dataUses: ['synthetic_nonclinical'],
        maxOutputTokens: null, effort: null, structuredOutput: false, timeoutMs: 15_000,
        qualification: { documentedOn: '2026-06-01', source: 'docs/adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md', measure: null } },
    { providerId: 'anthropic', operation: 'document_synthesis', model: 'claude-sonnet-4-6', dataUses: ['synthetic_nonclinical'],
        maxOutputTokens: 1_024, effort: null, structuredOutput: false, timeoutMs: 15_000,
        qualification: { documentedOn: '2026-06-01', source: 'docs/adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md', measure: null } },
    { providerId: 'openai', operation: 'dossier_step_entries', model: 'gpt-6.2-astra',
        dataUses: ['synthetic_nonclinical'], maxOutputTokens: 16_000, effort: null, structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'OpenAI API docs, models', measure: null } },
    { providerId: 'anthropic', operation: 'dossier_step_entries', model: 'claude-opus-5-5',
        dataUses: ['synthetic_nonclinical'], maxOutputTokens: 16_000, effort: 'medium', structuredOutput: true, timeoutMs: 120_000,
        qualification: { documentedOn: '2026-12-06', source: 'Claude API docs, models overview', measure: null } },
]);

export function qualifiedModelsFrom(rows: readonly QualifiedProviderModel[]) {
    return Object.freeze({
        qualifiedProviderModel(providerId: unknown, operation: unknown, model: unknown, dataUse?: unknown): QualifiedProviderModel | null {
            return rows.find((candidate) => candidate.providerId === providerId && candidate.operation === operation
                && candidate.model === model && (dataUse === undefined || (candidate.dataUses as readonly unknown[]).includes(dataUse))) ?? null;
        },
        qualifiedOperationModel(providerId: QualifiedCloudProvider, operation: QualifiedCloudOperation): QualifiedProviderModel | null {
            const matching = rows.filter((candidate) => candidate.providerId === providerId && candidate.operation === operation);
            return matching.length === 1 ? matching[0] : null;
        },
    });
}
const registry = qualifiedModelsFrom(QUALIFIED_PROVIDER_MODELS);
export const qualifiedProviderModel = registry.qualifiedProviderModel;
export const qualifiedOperationModel = registry.qualifiedOperationModel;

export const CLOUD_DATA_USE_PROFILES = Object.freeze({
    synthetic_nonclinical: Object.freeze({ egressProfileRef: 'egress.synthetic.v1', retentionProfileRef: 'retention.standard.v1',
        dataUseProfileRef: 'data-use.synthetic-nonclinical.v1' }),
    redacted_clinical: Object.freeze({ egressProfileRef: 'egress.redacted-clinical.v1', retentionProfileRef: 'retention.controller-declared.v1',
        dataUseProfileRef: 'data-use.redacted-clinical.v1' }),
} satisfies Record<QualifiedCloudDataUse, Readonly<Record<string, string>>>);
