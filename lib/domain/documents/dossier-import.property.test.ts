import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import {
    classifyDossierSource,
    collectDossierTaxCodes,
    evaluateDossierGroupIdentity,
    extractDossierCandidates,
    splitDossierUnits,
} from './dossier-import.ts';

const ODD_WEIGHTS: Record<string, number> = {
    '0': 1, '1': 0, '2': 5, '3': 7, '4': 9, '5': 13, '6': 15, '7': 17, '8': 19, '9': 21,
    A: 1, B: 0, C: 5, D: 7, E: 9, F: 13, G: 15, H: 17, I: 19, J: 21,
    K: 2, L: 4, M: 18, N: 20, O: 11, P: 3, Q: 6, R: 8, S: 12, T: 14,
    U: 16, V: 10, W: 22, X: 25, Y: 24, Z: 23,
};

const EVEN_WEIGHTS: Record<string, number> = {
    '0': 0, '1': 1, '2': 2, '3': 3, '4': 4, '5': 5, '6': 6, '7': 7, '8': 8, '9': 9,
    A: 0, B: 1, C: 2, D: 3, E: 4, F: 5, G: 6, H: 7, I: 8, J: 9,
    K: 10, L: 11, M: 12, N: 13, O: 14, P: 15, Q: 16, R: 17, S: 18, T: 19,
    U: 20, V: 21, W: 22, X: 23, Y: 24, Z: 25,
};

const LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ'.split('');
const MONTH_CODES = ['A', 'B', 'C', 'D', 'E', 'H', 'L', 'M', 'P', 'R', 'S', 'T'] as const;
const CADASTRAL_PREFIXES = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'I', 'L', 'M', 'Z'] as const;

function withCheckDigit(prefix15: string): string {
    let total = 0;
    for (let i = 0; i < 15; i += 1) {
        const ch = prefix15[i];
        total += i % 2 === 0 ? ODD_WEIGHTS[ch] : EVEN_WEIGHTS[ch];
    }
    return `${prefix15}${LETTERS[total % 26]}`;
}

const syntheticTaxCodeArb = fc
    .tuple(
        fc.array(fc.constantFrom(...LETTERS), { minLength: 6, maxLength: 6 }),
        fc.integer({ min: 0, max: 99 }),
        fc.constantFrom(...MONTH_CODES),
        fc.integer({ min: 1, max: 28 }),
        fc.boolean(),
        fc.constantFrom(...CADASTRAL_PREFIXES),
        fc.integer({ min: 100, max: 999 }),
    )
    .map(([letters, year, month, day, female, cadPrefix, cadNum]) => {
        const yy = String(year).padStart(2, '0');
        const dd = String(day + (female ? 40 : 0)).padStart(2, '0');
        return withCheckDigit(`${letters.join('')}${yy}${month}${dd}${cadPrefix}${cadNum}`);
    });

const syntheticDistinctTaxCodePairArb = fc
    .tuple(syntheticTaxCodeArb, syntheticTaxCodeArb)
    .filter(([a, b]) => a !== b);

const syntheticWordArb = fc
    .tuple(
        fc.constantFrom('Alpha', 'Beta', 'Gamma', 'Delta', 'Kappa', 'Sigma', 'Omega', 'Prova', 'Sintetico'),
        fc.constantFrom('Uno', 'Due', 'Tre', 'Quattro', 'Cinque', 'Test', 'Caso'),
    )
    .map(([first, second]) => `${first} ${second}`);

const patientBreakLabelArb = fc.oneof(
    syntheticWordArb.map((name) => `Paziente ${name}`),
    syntheticWordArb.map((name) => `Assistito ${name}`),
    syntheticWordArb.map((name) => `Paziente: ${name}`),
    syntheticWordArb.map((name) => `Assistito: ${name}`),
    fc.constantFrom('Referto clinico', 'Referto Clinico'),
);

const DEFAULT_SEED = 2026112901;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 100);

test('property: a patient label after a prescriber heading never attributes the patient tax code to the prescriber', () => {
    fc.assert(
        fc.property(
            syntheticDistinctTaxCodePairArb,
            patientBreakLabelArb,
            fc.constantFrom('Medico prescrittore', 'Medico Prescrittore'),
            fc.constantFrom('CF:', 'Codice fiscale:'),
            ([cfA, cfB], breakLabel, prescriberHeading, cfLabel) => {
                const patients = [
                    { id: 'synthetic-patient-a', taxCode: cfA },
                    { id: 'synthetic-patient-b', taxCode: cfB },
                ];
                const text = `Paziente CF ${cfA}\n${prescriberHeading}\n${breakLabel}\n${cfLabel} ${cfB}`;
                const taxCodes = collectDossierTaxCodes(text);
                const result = evaluateDossierGroupIdentity([{ taxCodes }], patients, 'synthetic-patient-a');
                assert.equal(result.status, 'mixed');
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: labeled prescriber blocks exclude only the prescriber tax code and match the patient', () => {
    fc.assert(
        fc.property(
            syntheticDistinctTaxCodePairArb,
            syntheticWordArb,
            ([cfA, cfB], doctorName) => {
                const patients = [
                    { id: 'synthetic-patient-a', taxCode: cfA },
                    { id: 'synthetic-patient-b', taxCode: cfB },
                ];
                const text = `Paziente CF ${cfA}\n\nMedico prescrittore\nDott. ${doctorName}\nCF: ${cfB}`;
                const taxCodes = collectDossierTaxCodes(text);
                const result = evaluateDossierGroupIdentity([{ taxCodes }], patients, 'synthetic-patient-a');
                assert.equal(result.status, 'matched');
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: TXT filenames and text/plain media types are rejected before dossier extraction', () => {
    fc.assert(
        fc.property(
            fc.string({ minLength: 1, maxLength: 24 }).filter((s) => /^[a-zA-Z0-9_-]+$/u.test(s)),
            fc.integer({ min: 1, max: 100_000 }),
            (stem, size) => {
                const head = new Uint8Array([0x54, 0x65, 0x73, 0x74]);
                const byExt = classifyDossierSource({ name: `${stem}.txt`, size, declaredType: '', head });
                assert.equal(byExt.extractable, false);
                const byMime = classifyDossierSource({ name: `${stem}.dat`, size, declaredType: 'text/plain; charset=utf-8', head });
                assert.equal(byMime.extractable, false);
            },
        ),
        { seed: SEED + 3, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: collectDossierTaxCodes is deterministic across repeated evaluations on synthetic documents', () => {
    fc.assert(
        fc.property(
            syntheticDistinctTaxCodePairArb,
            patientBreakLabelArb,
            ([cfA, cfB], breakLabel) => {
                const text = `Paziente CF ${cfA}\nMedico prescrittore\n${breakLabel}\nCF: ${cfB}`;
                assert.deepEqual(collectDossierTaxCodes(text), collectDossierTaxCodes(text));
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: a tax code repeated outside any explicit professional label is never excluded as professional_cf', () => {
    fc.assert(
        fc.property(
            syntheticDistinctTaxCodePairArb,
            ([cfA, cfB]) => {
                const text = `Paziente CF ${cfA}\nCodice fiscale medico: ${cfB}\n\nNote aggiuntive: ${cfB}`;
                const codes = collectDossierTaxCodes(text);
                const found = codes.find((c) => c.value === cfB);
                assert.ok(found !== undefined);
                assert.notEqual(found.role, 'professional_cf');
            },
        ),
        { seed: SEED + 4, numRuns: 60, interruptAfterTimeLimit: 5000 },
    );
});

test('property: a professional label separated from the tax code by unrelated lines never marks it as professional_cf', () => {
    fc.assert(
        fc.property(
            syntheticDistinctTaxCodePairArb,
            fc.constantFrom('Codice fiscale operatore:', 'Codice fiscale compilatore:'),
            ([cfA, cfB], label) => {
                const text = `Paziente CF ${cfA}\n${label}\nSezione intermedia sintetica\n${cfB}`;
                const codes = collectDossierTaxCodes(text);
                const found = codes.find((c) => c.value === cfB);
                assert.ok(found !== undefined);
                assert.notEqual(found.role, 'professional_cf');
            },
        ),
        { seed: SEED + 5, numRuns: 60, interruptAfterTimeLimit: 5000 },
    );
});

test('property: clinical abbreviations preserve the family subject of a diagnosis', () => {
    const fragments = fc.constantFrom(
        { phrase: 'deceduta per ca. Mammella', code: 'C50' },
        { phrase: 'dec. per IMA', code: 'I21' },
        { phrase: 'con diab. mell. tipo 2', code: 'E11' },
    );
    fc.assert(fc.property(fragments, fc.constantFrom('Madre', 'Padre'), fc.boolean(),
        ({ phrase, code }, relative, withPatientDiagnosis) => {
            const own = withPatientDiagnosis ? '. Diagnosi: ICD-10 I10 ipertensione' : '';
            const text = `${relative} ${phrase} ICD-10 ${code}${own}`;
            const { units } = splitDossierUnits(text, null);
            const { facts } = extractDossierCandidates({
                fileName: 'anamnesi-sintetica.pdf', text, units, documentDate: null, exemptionCodes: new Set(),
            });
            assert.deepEqual(facts.filter((fact) => fact.kind === 'diagnosis').map((fact) => fact.values.code),
                withPatientDiagnosis ? ['I10'] : []);
            assert.ok(facts.some((fact) => fact.kind === 'anamnesis' && fact.values.subject === 'familiare'));
        },
    ), { seed: SEED + 6, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 });
});

test('property: punctuation alone cannot attribute family ICD codes to the patient', () => {
    fc.assert(fc.property(fc.constantFrom('Madre', 'Padre'), fc.constantFrom('. ', '; '),
        fc.constantFrom('ICD-10 E11 diabete', 'ICD-10 I21 infarto', 'ICD-10 C50 carcinoma'),
        (relative, separator, code) => {
            const family = `${relative} con patologia${separator}${code}`;
            for (const text of [family, `${family}. Diagnosi: ICD-10 I10 ipertensione`]) {
                const { units } = splitDossierUnits(text, null);
                const { facts } = extractDossierCandidates({
                    fileName: 'anamnesi-sintetica.pdf', text, units, documentDate: null, exemptionCodes: new Set(),
                });
                assert.deepEqual(facts.filter((fact) => fact.kind === 'diagnosis').map((fact) => fact.values.code),
                    text === family ? [] : ['I10']);
                assert.ok(facts.some((fact) => fact.kind === 'anamnesis' && fact.values.subject === 'familiare'));
            }
        },
    ), { seed: SEED + 7, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 });
});
