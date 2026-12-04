import { execFileSync } from 'node:child_process';
import { lstatSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const exceptionsFile = 'scripts/privacy-sentinel-exceptions.json';
const testFile = /\.(?:test|spec)\.(?:[cm]?[jt]s|[jt]sx)$/u;

function isName(node, name) {
    return ts.isIdentifier(node) && node.text === name;
}

function includesArgument(node) {
    if (node && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
        && node.expression.name.text === 'includes') return node.arguments[0];
}

function addString(node, sentinels) {
    if (node && ts.isStringLiteralLike(node)) sentinels.add(node.text);
}

function addNegativeIncludes(node, sentinels) {
    if (!node) return;
    if (ts.isParenthesizedExpression(node)) addNegativeIncludes(node.expression, sentinels);
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken) {
        addNegativeIncludes(node.left, sentinels);
        addNegativeIncludes(node.right, sentinels);
    }
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
        addString(includesArgument(node.operand), sentinels);
    }
}

function extractSentinels(file, text) {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest);
    const sentinels = new Set();
    function visit(node) {
        if (ts.isForOfStatement(node) && ts.isVariableDeclarationList(node.initializer)
            && (node.initializer.flags & ts.NodeFlags.Const) && isName(node.initializer.declarations[0].name, 'sentinel')
            && ts.isArrayLiteralExpression(node.expression)) {
            for (const element of node.expression.elements) addString(element, sentinels);
        }
        if (ts.isCallExpression(node)) {
            const { expression, arguments: [value, expected] } = node;
            if (isName(expression, 'assert')) addNegativeIncludes(value, sentinels);
            if (ts.isPropertyAccessExpression(expression) && isName(expression.expression, 'assert')) {
                const method = expression.name.text;
                if (method === 'ok') addNegativeIncludes(value, sentinels);
                if ((method === 'equal' || method === 'strictEqual') && expected?.kind === ts.SyntaxKind.FalseKeyword) {
                    addString(includesArgument(value), sentinels);
                }
                if (method === 'doesNotMatch' && expected && ts.isRegularExpressionLiteral(expected)) {
                    sentinels.add(expected.text);
                }
            }
        }
        ts.forEachChild(node, visit);
    }
    visit(source);
    return sentinels;
}

function exceptionKey(file, sentinel) {
    return JSON.stringify([file, sentinel]);
}

function readExceptions(root) {
    const entries = JSON.parse(readFileSync(path.join(root, exceptionsFile), 'utf8'));
    if (!Array.isArray(entries)) throw new Error(`Atteso un elenco in ${exceptionsFile}.`);
    const exceptions = new Set();
    for (const entry of entries) {
        const { file, sentinel, reason } = entry ?? {};
        if (typeof file !== 'string' || !testFile.test(file) || typeof sentinel !== 'string'
            || typeof reason !== 'string' || !reason.trim()) {
            throw new Error(`Ogni eccezione in ${exceptionsFile} richiede file, sentinel e reason.`);
        }
        const key = exceptionKey(file, sentinel);
        if (exceptions.has(key)) throw new Error(`Eccezione duplicata in ${exceptionsFile}: ${key}`);
        exceptions.add(key);
    }
    return exceptions;
}

function removedSentinels(root, baseRef) {
    const git = (...args) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    const base = git('merge-base', baseRef, 'HEAD').trim();
    const changes = git('diff', '--name-status', '-z', '--find-renames', '--diff-filter=DMRT', base, '--').split('\0');
    const exceptions = readExceptions(root);
    const removed = [];
    for (let index = 0; index < changes.length - 1;) {
        const status = changes[index++];
        const file = changes[index++];
        const destination = status.startsWith('R') ? changes[index++] : file;
        if (!testFile.test(file)) continue;
        const before = extractSentinels(file, git('show', `${base}:${file}`));
        if (!before.size) continue;
        const target = path.join(root, destination);
        const after = status !== 'D' && testFile.test(destination) && lstatSync(target).isFile()
            ? extractSentinels(destination, readFileSync(target, 'utf8')) : new Set();
        const label = destination === file ? file : `${file} -> ${destination}`;
        for (const sentinel of before) {
            if (!after.has(sentinel) && !exceptions.has(exceptionKey(file, sentinel))) {
                removed.push(`${label}: sentinella di riservatezza rimossa ${JSON.stringify(sentinel)}`);
            }
        }
    }
    return removed;
}

function main() {
    const { values } = parseArgs({ options: { 'base-ref': { type: 'string', default: 'origin/main' } } });
    const baseRef = values['base-ref'];
    if (!baseRef || baseRef.startsWith('-')) throw new Error('Indica un riferimento Git valido con --base-ref.');
    const removed = removedSentinels(process.cwd(), baseRef);
    if (!removed.length) {
        console.log('Sentinelle di riservatezza conservate.');
        return;
    }
    console.error(removed.join('\n'));
    console.error(`Ripristina le sentinelle oppure aggiungi un caso di test senza rimuoverle. Per una rimozione intenzionale registra file (percorso sulla base), sentinel e reason in ${exceptionsFile}.`);
    process.exitCode = 1;
}

if (import.meta.main) main();
