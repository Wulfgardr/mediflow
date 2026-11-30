import test from 'node:test';
import assert from 'node:assert/strict';
import { readEncryptedList } from './encrypted-list.ts';
import { LEGACY_LOCKED_DATA_PLACEHOLDER, LOCKED_DATA_PLACEHOLDER } from './locked-field-guard.ts';

test('an absent list is empty, a list is itself, anything else is unreadable', () => {
    assert.deepEqual(readEncryptedList(undefined), []);
    assert.deepEqual(readEncryptedList(null), []);
    const list = [{ code: 'BA00', canonicalUri: 'urn:mediflow:sintetico:BA00' }];
    assert.equal(readEncryptedList(list), list);
    for (const value of [LOCKED_DATA_PLACEHOLDER, LEGACY_LOCKED_DATA_PLACEHOLDER, 'ENC:a:b', { code: 'BA00' }, 3]) assert.equal(readEncryptedList(value), null);
});

const READ_ONLY_EMPTY_FALLBACKS: Readonly<Record<string, string>> = {
    'lib/agent-visit-review.ts': 'riepilogo «In scheda» della revisione, raggiunto solo dopo aver escluso le liste illeggibili',
};

test('no caller turns an unreadable list into an empty one outside the reviewed read-only summaries', async () => {
    const { readdirSync, readFileSync } = await import('node:fs');
    const path = await import('node:path');
    const root = path.resolve(import.meta.dirname, '..');
    const files: string[] = [];
    const walk = (dir: string) => {
        for (const entry of readdirSync(path.join(root, dir), { withFileTypes: true })) {
            const relative = path.join(dir, entry.name);
            if (entry.isDirectory()) { if (!['node_modules', '.next', 'fixtures'].includes(entry.name)) walk(relative); }
            else if (/\.(ts|tsx|mjs)$/u.test(entry.name) && !/\.test\./u.test(entry.name)) files.push(relative);
        }
    };
    for (const dir of ['lib', 'components', 'app']) walk(dir);
    const fallback = /readEncryptedList[^;\n]*?\)\s*(?:\?\?|\|\|)\s*\[\]/gu;
    const found = files.flatMap(file => [...readFileSync(path.join(root, file), 'utf8').matchAll(fallback)].map(() => file));
    assert.equal(found.length, 2);
    assert.deepEqual([...new Set(found)].sort(), Object.keys(READ_ONLY_EMPTY_FALLBACKS).sort());
});
