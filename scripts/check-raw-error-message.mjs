#!/usr/bin/env node

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RATCHET_PATH = path.join(ROOT_DIR, 'scripts', 'raw-error-message-ratchet.json');
const ROOTS = ['components', 'app'];
const SKIPPED = [/^app\/api\//u, /\.test\.[cm]?[jt]sx?$/u, /\.spec\.[cm]?[jt]sx?$/u];

export const RAW_ERROR_MESSAGE_GUIDANCE =
    'Un modulo mostra il testo di un errore intercettato: può essere inglese o contenere il JSON del server. '
    + 'Usa writeFailureMessage(error, frase) da lib/write-failure-message.ts con una frase italiana del modulo.';

export const RAW_ERROR_MESSAGE_RATCHET = JSON.parse(fs.readFileSync(RATCHET_PATH, 'utf8'));

function isConsoleCall(node) {
    for (let current = node.parent; current; current = current.parent) {
        if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)
            && ts.isIdentifier(current.expression.expression) && current.expression.expression.text === 'console') return true;
        if (ts.isFunctionLike(current) || ts.isBlock(current)) return false;
    }
    return false;
}

function caughtNames(node) {
    const names = new Set();
    for (let current = node.parent; current; current = current.parent) {
        if (ts.isCatchClause(current) && current.variableDeclaration && ts.isIdentifier(current.variableDeclaration.name)) {
            names.add(current.variableDeclaration.name.text);
        }
        if ((ts.isArrowFunction(current) || ts.isFunctionExpression(current)) && ts.isCallExpression(current.parent)
            && ts.isPropertyAccessExpression(current.parent.expression) && current.parent.expression.name.text === 'catch') {
            for (const parameter of current.parameters) if (ts.isIdentifier(parameter.name)) names.add(parameter.name.text);
        }
    }
    return names;
}

function isTypedCheck(condition, name) {
    let node = condition;
    while (ts.isParenthesizedExpression(node)) node = node.expression;
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.BarBarToken) {
        return isTypedCheck(node.left, name) && isTypedCheck(node.right, name);
    }
    return ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.InstanceOfKeyword
        && receiver(node.left) === name && ts.isIdentifier(node.right) && node.right.text !== 'Error';
}

function isNarrowedToTypedError(node, name) {
    for (let child = node, current = node.parent; current; child = current, current = current.parent) {
        if (ts.isConditionalExpression(current) && current.whenTrue === child && isTypedCheck(current.condition, name)) return true;
        if (ts.isIfStatement(current) && current.thenStatement === child && isTypedCheck(current.expression, name)) return true;
        if (ts.isFunctionLike(current)) return false;
    }
    return false;
}

const READ_ONLY_OPERATORS = new Set([
    ts.SyntaxKind.EqualsEqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsEqualsToken,
    ts.SyntaxKind.EqualsEqualsToken, ts.SyntaxKind.ExclamationEqualsToken,
]);

function isOnlyInspected(node) {
    const parent = node.parent;
    if (!ts.isBinaryExpression(parent)) return false;
    if (READ_ONLY_OPERATORS.has(parent.operatorToken.kind)) return true;
    return parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken && parent.left === node;
}

function receiver(expression) {
    let node = expression;
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isTypeAssertionExpression(node)) {
        node = node.expression;
    }
    return ts.isIdentifier(node) ? node.text : null;
}

export function countRawErrorMessages(source, fileName = 'probe.tsx') {
    const kind = fileName.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, kind);
    let count = 0;
    const visit = node => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'message') {
            const name = receiver(node.expression);
            if (name && caughtNames(node).has(name) && !isConsoleCall(node) && !isOnlyInspected(node)
                && !isNarrowedToTypedError(node, name)) count += 1;
        }
        ts.forEachChild(node, visit);
    };
    visit(file);
    return count;
}

function listSources(directory) {
    const files = [];
    for (const entry of fs.readdirSync(path.join(ROOT_DIR, directory), { withFileTypes: true })) {
        const relative = `${directory}/${entry.name}`;
        if (entry.isDirectory()) files.push(...listSources(relative));
        else if (/\.tsx?$/u.test(entry.name) && !SKIPPED.some(pattern => pattern.test(relative))) files.push(relative);
    }
    return files;
}

export function countRepository() {
    const counts = {};
    for (const file of ROOTS.flatMap(listSources)) {
        const found = countRawErrorMessages(fs.readFileSync(path.join(ROOT_DIR, file), 'utf8'), file);
        if (found > 0) counts[file] = found;
    }
    return counts;
}

export function compareWithRatchet(counts, ratchet) {
    const problems = [];
    for (const [file, allowed] of Object.entries(ratchet)) {
        const found = counts[file] ?? 0;
        if (found > allowed) problems.push(`${file}: ${found} occorrenze, il ratchet ne ammette ${allowed}. ${RAW_ERROR_MESSAGE_GUIDANCE}`);
        else if (found < allowed) {
            problems.push(`${file}: ${found} occorrenze, il ratchet ne elenca ${allowed}. `
                + `Abbassa il numero in scripts/raw-error-message-ratchet.json${found === 0 ? ' togliendo il file' : ''}: l'elenco può solo diminuire.`);
        }
    }
    for (const [file, found] of Object.entries(counts)) {
        if (!(file in ratchet)) problems.push(`${file}: ${found} occorrenze fuori dal ratchet. ${RAW_ERROR_MESSAGE_GUIDANCE}`);
    }
    return problems;
}

function main() {
    const problems = compareWithRatchet(countRepository(), RAW_ERROR_MESSAGE_RATCHET);
    if (problems.length > 0) {
        console.error(problems.join('\n'));
        process.exit(1);
    }
    const total = Object.values(RAW_ERROR_MESSAGE_RATCHET).reduce((sum, count) => sum + count, 0);
    console.log(`Messaggi d'errore grezzi: ${total} occorrenze in ${Object.keys(RAW_ERROR_MESSAGE_RATCHET).length} file, nessuna nuova.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) main();
