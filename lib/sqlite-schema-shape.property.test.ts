import assert from 'node:assert/strict';
import test from 'node:test';
import Database from 'better-sqlite3';
import fc from 'fast-check';
import { schemaDifferences, schemaSnapshot } from './sqlite-schema-shape.ts';

const DEFAULT_SEED = 2026112953;
const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random'
    ? Date.now()
    : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? DEFAULT_SEED);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 60);

function compareDdl(leftSql: string, rightSql: string) {
    const leftDb = new Database(':memory:');
    const rightDb = new Database(':memory:');
    try {
        leftDb.exec(leftSql);
        rightDb.exec(rightSql);
        return schemaDifferences(schemaSnapshot(leftDb), schemaSnapshot(rightDb));
    } finally {
        leftDb.close();
        rightDb.close();
    }
}

const identArb = fc
    .array(fc.constantFrom(...'abcdefghijklmnopqrstuvwxyz'.split('')), { minLength: 3, maxLength: 10 })
    .map((chars) => `t_${chars.join('')}`);

test('property: equivalent SQLite DDL quoting, built-in type casing, and default FK actions produce zero schema differences', () => {
    fc.assert(
        fc.property(
            identArb,
            identArb,
            fc.constantFrom('TEXT', 'INTEGER'),
            (tableName, colName, colType) => {
                const unquoted = `CREATE TABLE ${tableName} (id TEXT PRIMARY KEY NOT NULL, ${colName} ${colType} NOT NULL)`;
                const doubleQuoted = `CREATE TABLE "${tableName}" ("id" ${colType === 'TEXT' ? 'text' : 'TEXT'} PRIMARY KEY NOT NULL, "${colName}" ${colType.toLowerCase()} NOT NULL)`;
                const backtickQuoted = `CREATE TABLE \`${tableName}\` (\`id\` TEXT PRIMARY KEY NOT NULL, \`${colName}\` ${colType} NOT NULL)`;
                assert.deepEqual(compareDdl(unquoted, doubleQuoted), []);
                assert.deepEqual(compareDdl(unquoted, backtickQuoted), []);

                const fkShort = `CREATE TABLE p_${tableName} (id TEXT PRIMARY KEY); CREATE TABLE c_${tableName} (id TEXT PRIMARY KEY, pid TEXT REFERENCES p_${tableName}(id) ON DELETE CASCADE)`;
                const fkExplicit = `CREATE TABLE "p_${tableName}" ("id" TEXT PRIMARY KEY); CREATE TABLE "c_${tableName}" ("id" TEXT PRIMARY KEY, "pid" TEXT REFERENCES "p_${tableName}"("id") ON UPDATE NO ACTION ON DELETE CASCADE)`;
                assert.deepEqual(compareDdl(fkShort, fkExplicit), []);
            },
        ),
        { seed: SEED, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: equivalent SQLite NOT NULL DEFAULT ordering and index quoting produce zero schema differences', () => {
    fc.assert(
        fc.property(
            identArb,
            identArb,
            (tableName, colName) => {
                const fullPlain = `CREATE TABLE k_${tableName} (${colName} TEXT, version INTEGER NOT NULL DEFAULT 1, PRIMARY KEY(${colName})); CREATE INDEX ix_${tableName} ON k_${tableName}(${colName} DESC);`;
                const fullQuoted = `CREATE TABLE \`k_${tableName}\` (\`${colName}\` text, \`version\` integer DEFAULT 1 NOT NULL, PRIMARY KEY(\`${colName}\`)); CREATE INDEX \`ix_${tableName}\` ON \`k_${tableName}\`(\`${colName}\` DESC);`;
                assert.deepEqual(compareDdl(fullPlain, fullQuoted), []);
            },
        ),
        { seed: SEED + 2, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});

test('property: quoted SQLite temporal column names stay distinct from unquoted special CHECK expressions', () => {
    fc.assert(
        fc.property(
            identArb,
            fc.constantFrom('current_date', 'current_time', 'current_timestamp'),
            fc.string({ minLength: 1, maxLength: 12 }).filter((s) => /^[a-z0-9_]+$/u.test(s)),
            (tableName, specialName, sentinel) => {
                const quotedCol = `CREATE TABLE ${tableName}("${specialName}" TEXT CHECK("${specialName}" <> '${sentinel}'))`;
                const specialExpr = `CREATE TABLE ${tableName}("${specialName}" TEXT CHECK(${specialName} <> '${sentinel}'))`;
                const diffs = compareDdl(quotedCol, specialExpr);
                assert.ok(diffs.length > 0);
            },
        ),
        { seed: SEED + 1, numRuns: NUM_RUNS, interruptAfterTimeLimit: 5000 },
    );
});
