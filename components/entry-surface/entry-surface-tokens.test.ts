import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

test('every Lume token used by the entry surface is defined', () => {
    const read = (path: string) => readFileSync(new URL(path, import.meta.url), 'utf8');
    const defined = new Set(Array.from(['lume-tokens', 'lume-motion', 'globals'].map(name => read(`../../app/${name}.css`)).join('\n').matchAll(/^\s*(--lume-[\w-]+)\s*:/gmu), match => match[1]));
    const used = new Set(Array.from(read('./entry-surface.module.css').matchAll(/var\((--lume-[\w-]+)/gu), match => match[1]));
    assert.ok(used.size > 0);
    assert.deepEqual([...used].filter(token => !defined.has(token)), []);
});
