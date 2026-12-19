import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import test from 'node:test';
import { checkRegistry, summarize, testTitles } from './check-defect-registry.mjs';

const SHA_A = 'a'.repeat(40);
const SHA_B = 'b'.repeat(40);
const PROPERTY = "import fc from 'fast-check';\ntest('property: lista intera', () => {});\nfor (const v of [1]) test(`property: versione ${v}`, () => {});\n";
const FILES = {
    'lib/sintetico.property.test.ts': PROPERTY,
    'lib/senza-proprieta.test.ts': "test('esempio singolo', () => {});\n",
    'lib/solo-fixture.test.ts': "const fixture = \"import fc from 'fast-check';\";\ntest('fixture', () => {});\n",
    'docs/formal/sintetico/Sintetico.tla': '---- MODULE Sintetico ----\n====\n',
};
const readFile = relative => (Object.hasOwn(FILES, relative) ? FILES[relative] : null);

function registry(overrides = {}) {
    return {
        schemaVersion: 1,
        classi: {
            K3: {
                invariante: 'Un campo non letto non viene sovrascritto.',
                condizione: [3, 6],
                proprieta: ['lib/sintetico.property.test.ts#property: lista intera'],
                modelli: ['docs/formal/sintetico/Sintetico.tla'],
            },
            K13: {
                invariante: 'Le date non si spostano.',
                condizione: [],
                proprieta: ['lib/sintetico.property.test.ts#property: versione ${v}'],
                modelli: [],
            },
        },
        difetti: [
            { sha: SHA_A, classe: 'K3', stato: 'provato', proprieta: 'lib/sintetico.property.test.ts#property: lista intera', seme: 2026120801 },
            { sha: SHA_B, classe: 'K13', stato: 'fuori_portata', motivo: 'Comportamento di un agente esterno.' },
        ],
        ...overrides,
    };
}

function check(value, options = {}) {
    return checkRegistry(value, { readFile, propertyFiles: ['lib/sintetico.property.test.ts'], ...options });
}

test('i titoli dei test si leggono anche dai template e dalle chiamate dentro un else', () => {
    const titles = testTitles(`if (x) run(); else test('property: a "b"', () => {});\ntest(\`property: versione \${v}\`, () => {});\nit("caso", () => {});`);
    assert.deepEqual([...titles].sort(), ['caso', 'property: a "b"', 'property: versione ${v}']);
});

test('un registro coerente passa e il riepilogo conta classi, difetti e proprietà', () => {
    assert.deepEqual(check(registry()), []);
    assert.equal(summarize(registry()), '2 classi, 2 difetti (1 provati), 2 proprietà in 1 file');
});

test('una versione di schema diversa da 1 e una chiave sconosciuta vengono rifiutate', () => {
    const problems = check(registry({ schemaVersion: 2, extra: true }));
    assert.ok(problems.some(problem => /schemaVersion deve essere 1/u.test(problem)));
    assert.ok(problems.some(problem => /Chiave sconosciuta nel registro: extra/u.test(problem)));
});

test('un riferimento a un file o a un test che non esiste è un riferimento morto', () => {
    const value = registry();
    value.classi.K3.proprieta = ['lib/sparito.property.test.ts#property: lista intera', 'lib/sintetico.property.test.ts#property: rinominata'];
    value.difetti[0].proprieta = 'lib/sintetico.property.test.ts#property: rinominata';
    const problems = check(value);
    assert.ok(problems.some(problem => /il file lib\/sparito\.property\.test\.ts non esiste/u.test(problem)));
    assert.ok(problems.some(problem => /nessun test «property: rinominata»/u.test(problem)));
});

test('un test che non importa fast-check, o lo cita solo in una stringa, non conta come proprietà', () => {
    const value = registry();
    value.classi.K3.proprieta.push('lib/senza-proprieta.test.ts#esempio singolo', 'lib/solo-fixture.test.ts#fixture');
    const problems = check(value);
    assert.ok(problems.some(problem => /lib\/senza-proprieta\.test\.ts non importa fast-check/u.test(problem)));
    assert.ok(problems.some(problem => /lib\/solo-fixture\.test\.ts non importa fast-check/u.test(problem)));
});

test('un modello TLA+ citato deve esistere in docs/formal', () => {
    const value = registry();
    value.classi.K3.modelli = ['docs/formal/assente/Assente.tla', 'docs/altro/Modello.tla'];
    const problems = check(value);
    assert.ok(problems.some(problem => /il modello docs\/formal\/assente\/Assente\.tla non esiste/u.test(problem)));
    assert.ok(problems.some(problem => /non è un file \.tla in docs\/formal/u.test(problem)));
});

test('un difetto provato richiede seme, classe valida e una proprietà della propria classe', () => {
    const value = registry();
    value.difetti.push(
        { sha: 'c'.repeat(40), classe: 'K13', stato: 'provato', proprieta: 'lib/sintetico.property.test.ts#property: lista intera', seme: 1 },
        { sha: 'd'.repeat(40), classe: 'K3', stato: 'provato', proprieta: 'lib/sintetico.property.test.ts#property: lista intera' },
        { sha: 'e'.repeat(40), classe: 'K99', stato: 'provato', proprieta: 'x#y', seme: 3 },
    );
    const problems = check(value);
    assert.ok(problems.some(problem => /difetto cccccccccc: la proprietà non appartiene alla classe K13/u.test(problem)));
    assert.ok(problems.some(problem => /difetto dddddddddd: un difetto provato richiede un seme/u.test(problem)));
    assert.ok(problems.some(problem => /difetto eeeeeeeeee: classe «K99» assente/u.test(problem)));
});

test('fuori portata senza motivo, stato ignoto, sha corto o ripetuto sono rifiutati', () => {
    const value = registry();
    value.difetti[1].motivo = '  ';
    value.difetti.push({ sha: SHA_A, classe: 'K3', stato: 'aperto' }, { sha: 'abc', classe: 'K3', stato: 'non_catturato' });
    const problems = check(value);
    assert.ok(problems.some(problem => /un difetto fuori portata richiede un motivo/u.test(problem)));
    assert.ok(problems.some(problem => /stato «aperto» non ammesso/u.test(problem)));
    assert.ok(problems.some(problem => /sha ripetuto/u.test(problem)));
    assert.ok(problems.some(problem => /commit completo di 40 cifre/u.test(problem)));
});

test('una classe senza proprietà o con condizioni fuori da 1..6 viene segnalata', () => {
    const value = registry();
    value.classi.K13.proprieta = [];
    value.classi.K3.condizione = [3, 7];
    const problems = check(value);
    assert.ok(problems.some(problem => /classe K13: nessuna proprietà collegata/u.test(problem)));
    assert.ok(problems.some(problem => /classe K3: condizione deve elencare/u.test(problem)));
});

test('un file fast-check non citato da nessuna classe viene segnalato', () => {
    const problems = check(registry(), { propertyFiles: ['lib/sintetico.property.test.ts', 'lib/nuova.property.test.ts'] });
    assert.deepEqual(problems, ['lib/nuova.property.test.ts usa fast-check ma nessuna classe del registro lo cita.']);
});

test('il cricchetto rifiuta una classe coperta che perde tutte le proprietà e un difetto provato declassato', () => {
    const base = registry();
    const value = registry();
    delete value.classi.K13;
    value.difetti = [{ ...value.difetti[0], classe: 'K3' }];
    value.difetti[0].stato = 'non_catturato';
    const problems = check(value, { baseRegistry: base });
    assert.ok(problems.some(problem => /classe K13: era coperta da proprietà e le ha perse tutte/u.test(problem)));
    assert.ok(problems.some(problem => /difetto aaaaaaaaaa: era provato e non lo è più/u.test(problem)));
    const moved = registry();
    moved.classi.K13.proprieta.push('lib/sintetico.property.test.ts#property: lista intera');
    moved.difetti[0].classe = 'K13';
    assert.deepEqual(check(moved, { baseRegistry: base }), ['difetto aaaaaaaaaa: era provato in K3, ora in K13.']);
});

test('il registro del repository supera il controllo', () => {
    const script = path.join(import.meta.dirname, 'check-defect-registry.mjs');
    const result = spawnSync(process.execPath, [script], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /check:defect-registry: ok, 14 classi/u);
});
