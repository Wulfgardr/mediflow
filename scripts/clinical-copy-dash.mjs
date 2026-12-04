import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const dash = '\u2014';
const jsxDash = /&(?:mdash|#0*8212|#x0*2014);/giu;
const appleDash = /\\#*u(?:2014|\{0*2014\})/giu;
const dashInSource = /\u2014|\\#*u(?:2014|\{0*2014\})|&(?:mdash|#0*8212|#x0*2014);/iu;
const appleString = /\/\/[^\n]*|\/\*[\s\S]*?\*\/|(#+)?("""[\s\S]*?"""|"(?:\\.|[^"\\\n])*")\1/gu;

export function isDashCopySource(file, curated = []) {
    if (/(?:^|\/)(?:__tests__|fixtures|__fixtures__|__mocks__)(?:\/|$)|\.(?:test|spec|stories)\.[^/]+$/u.test(file)) return false;
    const web = /^(?:app\/(?!api\/)|components\/|hooks\/).*\.[cm]?[jt]sx?$/u;
    const apple = /^native\/(?:MediFlowAppleApp\/(?:Sources|Resources)|MediFlowMac\/Sources)\/.*\.(?:swift|strings|stringsdict|xcstrings|storyboard|xib)$/u;
    return web.test(file) || apple.test(file) || curated.includes(file);
}

function webLiterals(file, source) {
    const ast = ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true);
    const fragments = [];
    function visit(node) {
        const jsx = ts.isJsxText(node) || ts.isJsxAttribute(node.parent ?? ast);
        if (ts.isStringLiteralLike(node) || ts.isTemplateLiteralToken(node) || ts.isJsxText(node)) {
            const text = jsx ? node.text.replace(jsxDash, dash) : node.text;
            if (text.includes(dash)) fragments.push({
                text, line: ast.getLineAndCharacterOfPosition(node.getStart(ast)).line + 1,
            });
        }
        ts.forEachChild(node, visit);
    }
    visit(ast);
    return fragments;
}

function appleLiterals(file, source) {
    if (file.endsWith('.xcstrings')) {
        return Array.from(source.matchAll(/"value"\s*:\s*("(?:\\.|[^"\\])*")/gu), match => ({
            text: JSON.parse(match[1]), offset: match.index,
        }));
    }
    if (/\.(?:stringsdict|storyboard|xib)$/u.test(file)) {
        return Array.from(source.matchAll(/<string(?:\s[^>]*)?>([^<]*)<\/string>|\b(?:text|title|placeholder|label)="([^"]*)"/gu),
            match => ({ text: (match[1] ?? match[2]).replace(jsxDash, dash), offset: match.index }));
    }
    return Array.from(source.matchAll(appleString)).filter(match => match[2]).map(match => ({
        text: match[2].replace(/^"""|"""$|^"|"$/gu, '').replace(appleDash, dash),
        offset: match.index,
    }));
}

export function dashCopyRows(file, source) {
    if (!dashInSource.test(source)) return [];
    const rows = /\.[cm]?[jt]sx?$/u.test(file) ? webLiterals(file, source)
        : appleLiterals(file, source).filter(row => row.text.includes(dash))
            .map(row => ({ text: row.text, line: source.slice(0, row.offset).split('\n').length }));
    return rows.map(({ text, line }) => ({ file, line, text: text.replace(/\s+/gu, ' ').trim() }));
}

export function checkDashCopy(rows, baseline) {
    const remaining = new Map(Object.entries(baseline).map(([file, entries]) => [file, [...entries]]));
    const violations = rows.filter(row => {
        const entries = remaining.get(row.file);
        const index = entries?.indexOf(row.text) ?? -1;
        if (index < 0) return true;
        entries.splice(index, 1);
        return false;
    });
    const stale = [...remaining].flatMap(([file, entries]) => entries.map(text => ({ file, text })));
    return { violations, stale };
}

function readCopySource(file) {
    const bytes = readFileSync(file);
    if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
    if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
    return bytes.toString('utf8');
}

export function readDashCopy(root, curated) {
    const files = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
    return [...new Set(files)].filter(file => isDashCopySource(file, curated)).flatMap(file => {
        const full = path.join(root, file);
        return lstatSync(full, { throwIfNoEntry: false })?.isFile() ? dashCopyRows(file, readCopySource(full)) : [];
    });
}
