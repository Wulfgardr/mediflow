import { execFileSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import path from 'node:path';

const index = 'docs/markdown-index.md';
const indexRow = /^\|\s*\[[^\]]+\]\((?:<([^>]+)>|([^\s)]+))\)\s*\|/gmu;

export function compareMarkdownIndex(tracked, source) {
    const indexed = new Set();
    for (const [, enclosed, bare] of source.matchAll(indexRow)) {
        const target = enclosed ?? bare;
        if (/^(?:[a-z][a-z\d+.-]*:|\/\/)/iu.test(target)) continue;
        const file = decodeURIComponent(target.split(/[?#]/u, 1)[0]);
        if (!/\.md$/iu.test(file)) continue;
        indexed.add(path.posix.normalize(path.posix.join(path.posix.dirname(index), file)));
    }
    const files = new Set(tracked);
    return {
        missing: [...files].filter(file => !indexed.has(file)).sort(),
        ghost: [...indexed].filter(file => !files.has(file)).sort(),
    };
}

export function checkMarkdownIndex(root) {
    const tracked = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' })
        .split('\0').filter(file => /\.md$/iu.test(file));
    return compareMarkdownIndex(tracked, readFileSync(path.join(root, index), 'utf8'));
}

if (import.meta.main) {
    const { missing, ghost } = checkMarkdownIndex(path.resolve(import.meta.dirname, '..'));
    for (const file of missing) console.error(`MARKDOWN_INDEX_MISSING: aggiungi ${file} a ${index}`);
    for (const file of ghost) console.error(`MARKDOWN_INDEX_GHOST: aggiorna o rimuovi ${file} da ${index}`);
    if (missing.length || ghost.length) process.exitCode = 1;
    else console.log('Indice Markdown allineato ai file tracciati.');
}
