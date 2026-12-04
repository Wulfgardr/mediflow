import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkMarkdownIndex } from './check-markdown-index.mjs';

test('untracked files and archive links are allowed, missing and stale tracked entries fail the inventory', (t) => {
    const root = mkdtempSync(path.join(tmpdir(), 'mediflow-markdown-index-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const git = (...args) => execFileSync('git', args, { cwd: root });
    const write = (file, text) => writeFileSync(path.join(root, file), text);
    const index = 'docs/markdown-index.md';
    const rows = file => `| [Indice](./markdown-index.md) | Inventario |\n| [Guida](${file}) | Avvio |\n`
        + '| [Archivio](https://example.test/ritirato.md) | Storico |\n';
    git('init', '--quiet');
    mkdirSync(path.join(root, 'docs'));
    write(index, rows('../guida%20iniziale.MD#avvio'));
    write('guida iniziale.MD', '# Guida');
    write('bozza.md', '# Bozza');
    git('add', index, 'guida iniziale.MD');
    assert.deepEqual(checkMarkdownIndex(root), { missing: [], ghost: [] });

    git('mv', 'guida iniziale.MD', 'nuova.md');
    assert.deepEqual(checkMarkdownIndex(root), { missing: ['nuova.md'], ghost: ['guida iniziale.MD'] });
    write(index, rows('../nuova.md'));
    assert.deepEqual(checkMarkdownIndex(root), { missing: [], ghost: [] });
});
