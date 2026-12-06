import assert from 'node:assert/strict';
import test from 'node:test';
import {
    CLINICAL_ADMISSION_THRESHOLDS, QUALIFIED_PROVIDER_MODELS, measurePassesThreshold, qualifiedModelsFrom, qualifyProviderModels, type DeclaredProviderModel,
} from './provider-qualified-models.ts';

const THRESHOLD = CLINICAL_ADMISSION_THRESHOLDS.dossier_step_entries!;
const PASSING = { bench: THRESHOLD.bench, measuredOn: '2026-12-06', totalFacts: THRESHOLD.totalFacts, completeFacts: THRESHOLD.minCompleteFacts,
    wrongWithoutDoubt: 0, readableNames: 0 };
const clinicalRow = (measure: typeof PASSING): DeclaredProviderModel => ({ providerId: 'anthropic', operation: 'dossier_step_entries', model: 'claude-opus-5-5',
    dataUses: ['synthetic_nonclinical', 'redacted_clinical'], maxOutputTokens: 16_000, effort: 'medium', structuredOutput: true, timeoutMs: 120_000,
    qualification: { documentedOn: '2026-12-06', source: 'misura sintetica', measure } });

test('nel repository nessuna riga ammette dati clinici senza una misura che supera la soglia dell’operazione', () => {
    for (const row of QUALIFIED_PROVIDER_MODELS) {
        if (!row.dataUses.includes('redacted_clinical')) continue;
        assert.ok(measurePassesThreshold(row.qualification.measure, CLINICAL_ADMISSION_THRESHOLDS[row.operation]), `${row.providerId}/${row.operation}`);
    }
    assert.deepEqual(QUALIFIED_PROVIDER_MODELS.filter((row) => row.operation === 'dossier_step_entries').map((row) => row.dataUses), [['synthetic_nonclinical'], ['synthetic_nonclinical']]);
});

test('la classe clinica resta solo con una misura registrata sul banco e oltre la soglia', () => {
    assert.deepEqual(qualifyProviderModels([clinicalRow(PASSING)])[0].dataUses, ['synthetic_nonclinical', 'redacted_clinical']);
    const failing = [
        { ...PASSING, completeFacts: THRESHOLD.minCompleteFacts - 1 },
        { ...PASSING, wrongWithoutDoubt: THRESHOLD.maxWrongWithoutDoubt + 1 },
        { ...PASSING, readableNames: THRESHOLD.maxReadableNames + 1 },
        { ...PASSING, bench: 'altro-banco' },
        { ...PASSING, totalFacts: THRESHOLD.totalFacts - 1, completeFacts: THRESHOLD.totalFacts - 1 },
        { ...PASSING, measuredOn: 'ieri' },
        { ...PASSING, measuredOn: '2026-02-30' },
        { ...PASSING, measuredOn: '2026-13-01' },
        { ...PASSING, measuredOn: '2025-02-29' },
        { ...PASSING, measuredOn: '2026-04-31' },
        { ...PASSING, completeFacts: THRESHOLD.totalFacts + 1 },
    ];
    for (const measure of failing) assert.deepEqual(qualifyProviderModels([clinicalRow(measure)])[0].dataUses, ['synthetic_nonclinical'], JSON.stringify(measure));
    const withoutMeasure = { ...clinicalRow(PASSING), qualification: { documentedOn: '2026-12-06', source: 'x', measure: null } } as unknown as DeclaredProviderModel;
    assert.deepEqual(qualifyProviderModels([withoutMeasure])[0].dataUses, ['synthetic_nonclinical']);
    const synthesis = { ...clinicalRow(PASSING), operation: 'document_synthesis' } as DeclaredProviderModel;
    assert.deepEqual(qualifyProviderModels([synthesis])[0].dataUses, ['synthetic_nonclinical']);
});

test('una sola riga per provider e operazione: con due righe nessun modello è qualificato', () => {
    const rows = qualifyProviderModels([clinicalRow(PASSING)]);
    assert.equal(qualifiedModelsFrom(rows).qualifiedOperationModel('anthropic', 'dossier_step_entries')?.model, 'claude-opus-5-5');
    const twice = qualifyProviderModels([clinicalRow(PASSING), { ...clinicalRow(PASSING), model: 'claude-sonnet-5-5' }]);
    assert.equal(qualifiedModelsFrom(twice).qualifiedOperationModel('anthropic', 'dossier_step_entries'), null);
});

test('una data di misura valida resta valida, anche il 29 febbraio di un anno bisestile', () => {
    for (const measuredOn of ['2026-12-06', '2024-02-29', '2026-01-31']) {
        assert.deepEqual(qualifyProviderModels([clinicalRow({ ...PASSING, measuredOn })])[0].dataUses, ['synthetic_nonclinical', 'redacted_clinical'], measuredOn);
    }
});

test('le righe qualificate e i loro usi non si cambiano a runtime', () => {
    const rows = [...QUALIFIED_PROVIDER_MODELS, ...qualifyProviderModels([clinicalRow(PASSING)])];
    assert.ok(Object.isFrozen(QUALIFIED_PROVIDER_MODELS));
    for (const row of rows) {
        assert.ok(Object.isFrozen(row) && Object.isFrozen(row.dataUses) && Object.isFrozen(row.qualification));
        assert.throws(() => (row.dataUses as string[]).push('redacted_clinical'), TypeError);
    }
});
