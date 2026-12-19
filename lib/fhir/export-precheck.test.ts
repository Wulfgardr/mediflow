import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { FhirScaleScoreError } from './clinical-adapter';
import { buildFhirBundleFromRecords } from './bundle-mapper';
import { FhirExportPrecheckError, buildFhirDiagnosisWarningMessage, prepareFhirBundleFromRecords, type FhirDiagnosisCodingWarning } from './export-precheck';
import type { FhirBundleInput } from './types';
import { buildFhirExportBlockingToast } from './export-error-message';
import { LEGACY_LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER } from '../locked-field-guard';

function fixture(): FhirBundleInput {
    return JSON.parse(readFileSync(new URL('../../native/contracts/fhir-golden-input.v1.json', import.meta.url), 'utf8'));
}

test('recognized diagnoses release the unchanged bundle without a warning prompt', async () => {
    const input = fixture();
    input.patient.diagnoses = ['ICD-9', 'ICD-10', 'ICD-11'].map((system) => ({
        ...input.patient.diagnoses![0], system,
    }));
    const before = structuredClone(input);
    const bundle = await prepareFhirBundleFromRecords(input, () => {
        assert.fail('Recognized systems must not prompt');
    });
    assert.deepEqual(bundle, buildFhirBundleFromRecords(input));
    assert.deepEqual(await prepareFhirBundleFromRecords(input), bundle);
    assert.deepEqual(input, before);
});

test('unknown and blank diagnoses require confirmation and emit only stable local warning details', async () => {
    const input = fixture();
    const source = input.patient.diagnoses![0];
    input.patient.diagnoses = [
        { ...source, id: 'synthetic-unknown', system: 'UNKNOWN-SYNTHETIC' },
        { ...source, id: undefined, system: '' },
        { ...source, id: undefined, system: '   ' },
        { ...source, id: 'synthetic-known', system: 'ICD-11' },
    ];
    const before = structuredClone(input);
    await assert.rejects(prepareFhirBundleFromRecords(input), /FHIR_DIAGNOSIS_WARNINGS_REQUIRE_CONFIRMATION/);
    assert.equal(await prepareFhirBundleFromRecords(input, () => false), null);
    const promptFailure = new Error('Synthetic prompt failure');
    await assert.rejects(prepareFhirBundleFromRecords(input, () => { throw promptFailure; }), promptFailure);

    let observed: readonly FhirDiagnosisCodingWarning[] = [];
    const bundle = await prepareFhirBundleFromRecords(input, async (warnings) => {
        observed = warnings;
        return true;
    });
    assert.ok(bundle);
    const conditions = bundle.entry!.slice(1, 5).map(({ resource }) => {
        assert.equal(resource?.resourceType, 'Condition');
        return resource!;
    });
    assert.deepEqual(observed, input.patient.diagnoses.slice(0, 3).map((diagnosis, index) => ({
        code: 'UNSUPPORTED_DIAGNOSIS_SYSTEM', severity: 'warning', category: 'diagnosis',
        recordId: diagnosis.id || conditions[index].id,
        path: `/patient/diagnoses/${index}/system`,
    })));
    assert.equal(new Set(observed.map(({ recordId }) => recordId)).size, 3);
    for (const condition of conditions.slice(0, 3)) {
        assert.equal(condition.resourceType, 'Condition');
        if (condition.resourceType === 'Condition') assert.deepEqual(condition.code, { text: source.description });
    }
    const baseline = buildFhirBundleFromRecords({ ...input, patient: { ...input.patient, diagnoses: [] } });
    assert.deepEqual([bundle.entry![0], ...bundle.entry!.slice(5)], baseline.entry);
    assert.equal(bundle.timestamp, baseline.timestamp);
    assert.equal(bundle.type, baseline.type);
    assert.deepEqual(await prepareFhirBundleFromRecords(input, () => true), bundle);
    assert.deepEqual(input, before);
    assert.equal(JSON.stringify(observed).includes(source.description), false);
    assert.equal(JSON.stringify(observed).includes(source.code), false);
    assert.equal(buildFhirDiagnosisWarningMessage(observed),
        '3 diagnosi hanno un sistema di codifica non riconosciuto o vuoto. Il file conserverà la descrizione di queste diagnosi senza la codifica. Vuoi proseguire?');
});

test('a patient without diagnoses needs no diagnosis warning confirmation', async () => {
    const input = fixture();
    delete input.patient.diagnoses;
    assert.deepEqual(await prepareFhirBundleFromRecords(input), buildFhirBundleFromRecords(input));
});

for (const score of [1.5, 2147483648, -2147483649, NaN, 'invalid', '', ' ', null, undefined, Infinity, -Infinity, '1.5', '2147483648', '-2147483649', '1.0000000000000001', '1e-999', '1e3']) {
    test(`invalid scale score (${typeof score}) ${String(score)} blocks the entire export before warning confirmation`, async () => {
        const input = fixture();
        input.patient.diagnoses![0].system = 'UNKNOWN';
        const entry = { ...input.entries[1], id: 'synthetic-invalid-score', type: 'scale' as const,
            metadata: { title: 'Synthetic scale', score } };
        input.entries.push(entry);
        const before = structuredClone(input);
        const isBlockingScoreError = (error: unknown) => {
            assert.ok(error instanceof FhirScaleScoreError);
            assert.equal(error.code, 'INVALID_SCALE_SCORE');
            assert.equal(error.severity, 'error');
            assert.equal(error.recordId, entry.id);
            return true;
        };
        assert.throws(() => buildFhirBundleFromRecords(input), isBlockingScoreError);
        await assert.rejects(prepareFhirBundleFromRecords(input, () => {
            assert.fail('Blocking errors cannot be bypassed by confirming warnings');
        }), (error: unknown) => {
            assert.ok(error instanceof FhirExportPrecheckError);
            assert.equal(error.code, 'INVALID_SCALE_SCORE');
            assert.equal(error.severity, 'error');
            assert.equal(error.category, 'scale');
            assert.equal(error.recordId, entry.id);
            assert.equal(error.message, 'INVALID_SCALE_SCORE');
            assert.equal(JSON.stringify(error).includes('Synthetic scale'), false);
            return true;
        });
        assert.deepEqual(input, before);
    });
}

test('deleted scales with invalid scores are excluded without blocking export', async () => {
    const input = fixture();
    input.entries.push({ ...input.entries[1], id: 'synthetic-deleted-scale', type: 'scale',
        deletedAt: input.generatedAt, metadata: { score: 1.5 } });
    const bundle = await prepareFhirBundleFromRecords(input);
    assert.deepEqual(bundle, buildFhirBundleFromRecords({ ...input, entries: input.entries.slice(0, -1) }));
});

for (const title of ['', '   ', undefined, null, 3]) {
    test(`precheck blocks invalid scale title ${String(title)} before mapping and diagnosis warnings`, async () => {
        const input = fixture();
        input.patient.diagnoses![0].system = 'UNKNOWN';
        input.entries.push({ ...input.entries[1], id: 'synthetic-invalid-title', type: 'scale',
            metadata: { title, score: 3 } });
        const before = structuredClone(input);
        await assert.rejects(prepareFhirBundleFromRecords(input, () => {
            assert.fail('Invalid titles must block before diagnostic warnings');
        }), (error: unknown) => {
            assert.ok(error instanceof FhirExportPrecheckError);
            assert.equal(error.code, 'INVALID_SCALE_TITLE');
            assert.equal(error.recordId, 'synthetic-invalid-title');
            assert.equal(error.message, 'INVALID_SCALE_TITLE');
            return true;
        });
        assert.deepEqual(input, before);
    });
}

test('scale precheck blocks before Bundle construction even when another mapper field is invalid', async () => {
    const input = fixture();
    input.generatedAt = 'invalid-synthetic-date';
    input.entries.push({ ...input.entries[1], id: 'synthetic-before-mapping', type: 'scale',
        metadata: { title: 'Synthetic scale', score: 1.5 } });
    await assert.rejects(prepareFhirBundleFromRecords(input), (error: unknown) => {
        assert.ok(error instanceof FhirExportPrecheckError);
        assert.equal(error.code, 'INVALID_SCALE_SCORE');
        assert.equal(error.recordId, 'synthetic-before-mapping');
        return true;
    });
});

test('precheck blocks diagnoses without a valid recording date before coding confirmation', async () => {
    for (const date of [undefined, null, '2025-02-29']) {
        const input = fixture();
        input.patient.diagnoses = [{ id: 'undated', code: 'SYN', description: 'Synthetic diagnosis', system: 'UNKNOWN', date }];
        await assert.rejects(prepareFhirBundleFromRecords(input, () => assert.fail('Unexpected warning confirmation')),
            { name: 'FhirExportPrecheckError', code: 'INVALID_DATE', category: 'diagnosis', recordId: 'undated' });
    }
});

test('precheck blocks unrepresentable encounters and ignores a deleted one', async () => {
    const input = fixture();
    const entry = input.entries[0];
    for (const [type, setting] of [['visit', undefined], ['exam', 'hospital'], ['hospitalization', 'ambulatory']] as const) {
        input.entries = [{ ...entry, type, setting }];
        await assert.rejects(prepareFhirBundleFromRecords(input), {
            name: 'FhirExportPrecheckError', code: 'INVALID_ENCOUNTER_PAIR', category: 'entry', recordId: entry.id,
        });
        input.entries[0].deletedAt = input.generatedAt;
        assert.ok(await prepareFhirBundleFromRecords(input));
    }
});

test('a missing therapy start cannot be replaced by another date in the export', async () => {
    const input = fixture();
    const [therapy] = input.therapies;
    assert.ok(therapy);
    therapy.startDate = '';
    therapy.endDate = '2026-10-20';
    await assert.rejects(prepareFhirBundleFromRecords(input), {
        code: 'INVALID_DATE', category: 'therapy', recordId: therapy.id,
    });
});

test('precheck blocks an inverted historical therapy period', async () => {
    const input = fixture();
    input.therapies[0].endDate = '2000-01-01';
    await assert.rejects(prepareFhirBundleFromRecords(input), {
        code: 'INVALID_DATE', category: 'therapy', recordId: input.therapies[0].id,
    });
});

test('an unreadable diagnosis list blocks the export and says so instead of failing or exporting without diagnoses', async () => {
    for (const unreadable of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, { code: 'SYN' }]) {
        const input = fixture();
        Object.assign(input.patient, { diagnoses: unreadable });
        const expected = { name: 'FhirExportPrecheckError', code: 'UNREADABLE_DIAGNOSES', category: 'diagnosis', recordId: input.patient.id };
        assert.throws(() => buildFhirBundleFromRecords(input), expected);
        await assert.rejects(prepareFhirBundleFromRecords(input, () => assert.fail('Unexpected warning confirmation')), expected);
    }
    const toast = buildFhirExportBlockingToast(new FhirExportPrecheckError('UNREADABLE_DIAGNOSES', 'p', 'diagnosis'), undefined);
    assert.equal(toast.description, 'Le diagnosi della scheda non sono leggibili con la chiave di questa sessione.');
});
