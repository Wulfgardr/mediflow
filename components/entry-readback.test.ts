import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { runInNewContext } from 'node:vm';
import ts from 'typescript';
import { sourceVariableDeclaration } from '../scripts/test-support/source-structure.mjs';

test('«Rileggi voce» rilegge anche gli elementi registrati con la voce', async () => {
    const source = readFileSync('components/patient-entry-composer.tsx', 'utf8');
    const retry = source.match(/onClick=\{\(\) => void (readBack\([^)]*\))\}>Rileggi voce</u)?.[1];
    assert.ok(retry);
    const committed = { entryId: 'synthetic-entry', items: [{ id: 'synthetic-item', kind: 'therapy' }] };
    const shown: string[][] = [], failed: boolean[] = [], registered: string[] = [];
    let sourceEntryId = committed.entryId;
    const scope = {
        id: 'patient', savedId: committed.entryId, committedReceipt: { current: committed },
        readSavedEntry: async (id: string) => ({ id, content: 'Visita sintetica.' }),
        deriveVaccinationCheckups: () => [], checkupsFor: () => [],
        db: {
            patients: { get: async () => ({}) },
            therapies: { query: ({ patientId }: { patientId: string }) => ({
                toArray: async ({ rejectAuthUnavailable }: { rejectAuthUnavailable: boolean }) => {
                    assert.equal(patientId, 'patient');
                    assert.equal(rejectAuthUnavailable, true);
                    if (!sourceEntryId) throw new Error('Accesso scaduto');
                    return [{ id: 'synthetic-item', sourceEntryId }];
                },
            }) },
        },
        setReceipt: (value: { read: ReadonlySet<string> }) => shown.push([...value.read]),
        setRegistered: (entry: { id: string }) => registered.push(entry.id),
        setReadbackFailed: (value: boolean) => failed.push(value),
    };
    const functions = ['showRegistered', 'readBack'].map(name => `const ${sourceVariableDeclaration(source, name)}`).join(';\n');
    const code = ts.transpileModule(functions, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    for (sourceEntryId of [committed.entryId, 'another-entry', '']) {
        await runInNewContext(`(async () => { ${code}\nawait ${retry}; })()`, scope);
    }
    assert.deepEqual(shown, [['synthetic-item'], []]);
    assert.deepEqual(registered, [committed.entryId, committed.entryId]);
    assert.deepEqual(failed, [false, false, false, true]);
});
