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
    const committed = { entryId: 'synthetic-entry', items: [{ id: 'synthetic-item' }] };
    const shown: unknown[] = [];
    const scope = {
        savedId: committed.entryId, committedReceipt: { current: committed }, committedCheckups: { current: [] },
        readSavedEntry: async () => ({ id: committed.entryId }), readBackItems: async () => new Set(['synthetic-item']),
        setReceipt: (value: { read: ReadonlySet<string> | null }) => shown.push([...value.read ?? []]),
        setRegistered: () => undefined, setReadbackFailed: () => undefined,
    };
    const code = ts.transpileModule(`const ${sourceVariableDeclaration(source, 'readBack').replace(/^const /u, '')};`, { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    await runInNewContext(`(async () => { ${code}\nawait ${retry}; })()`, scope);
    assert.deepEqual(shown, [['synthetic-item']]);
});
