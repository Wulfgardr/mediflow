import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const selections = [
    'lib/**/*.test.{js,jsx,ts,tsx,cjs,mjs,cts,mts}',
    'scripts/**/*.{test,spec}.{js,jsx,ts,tsx,cjs,mjs,cts,mts}',
    'e2e/**/*.spec.{js,jsx,ts,tsx,cjs,mjs,cts,mts}',
];

function isSelection(expression) {
    if (!expression) return false;
    if (ts.isAwaitExpression(expression) || ts.isParenthesizedExpression(expression) || ts.isAsExpression(expression)) return isSelection(expression.expression);
    if (ts.isArrayLiteralExpression(expression)) return expression.elements.length === 0;
    if (!ts.isCallExpression(expression)) return false;
    const target = expression.expression;
    return ts.isIdentifier(target) ? target.text === 'globSync'
        : ts.isPropertyAccessExpression(target) && ['filter', 'globSync'].includes(target.name.text);
}

function lengthOf(node, name) {
    return ts.isPropertyAccessExpression(node) && node.name.text === 'length'
        && ts.isIdentifier(node.expression) && node.expression.text === name;
}

function provesNonempty(call, name) {
    if (!name || !ts.isCallExpression(call)) return false;
    const [arg, count] = call.arguments;
    if (!arg) return false;
    const target = call.expression.getText();
    if (target === 'assert.deepEqual' || target === 'assert.deepStrictEqual') {
        return ts.isIdentifier(arg) && arg.text === name && count && ts.isArrayLiteralExpression(count)
            && count.elements.some(element => !ts.isSpreadElement(element));
    }
    if (target === 'assert.equal' || target === 'assert.strictEqual') {
        return lengthOf(arg, name) && count && ts.isNumericLiteral(count) && Number(count.text) > 0;
    }
    if (target !== 'assert.ok' && target !== 'assert') return false;
    if (lengthOf(arg, name)) return true;
    if (!ts.isBinaryExpression(arg) || !lengthOf(arg.left, name) || !ts.isNumericLiteral(arg.right)) return false;
    return arg.operatorToken.kind === ts.SyntaxKind.GreaterThanToken && Number(arg.right.text) >= 0
        || arg.operatorToken.kind === ts.SyntaxKind.GreaterThanEqualsToken && Number(arg.right.text) >= 1;
}

function uncheckedMatrix(body) {
    if (!body || !ts.isBlock(body)) return;
    const statements = body.statements;
    const loop = statements.at(-1);
    if (!loop || !ts.isForOfStatement(loop)) return;
    const setup = statements.slice(0, -1);
    if (!setup.every(s => ts.isVariableStatement(s) || ts.isExpressionStatement(s) && ts.isCallExpression(s.expression)
        && /^assert(?:\.|$)/u.test(s.expression.expression.getText()))) return;
    const source = loop.expression;
    const name = ts.isIdentifier(source) ? source.text : undefined;
    const binding = setup.filter(ts.isVariableStatement).flatMap(s => [...s.declarationList.declarations])
        .find(d => ts.isIdentifier(d.name) && d.name.text === name);
    if (!isSelection(binding?.initializer ?? source)) return;
    if (binding && setup.slice(setup.indexOf(binding.parent.parent) + 1)
        .some(s => ts.isExpressionStatement(s) && provesNonempty(s.expression, name))) return;
    return loop;
}

export function checkTestVacuity(root) {
    const problems = [];
    let files = 0;
    for (const pattern of selections) {
        const matches = fs.globSync(pattern, { cwd: root }).sort();
        if (!matches.length) problems.push(pattern + ': no matching test files');
        for (const file of matches) {
            files++;
            const source = ts.createSourceFile(file, fs.readFileSync(path.join(root, file), 'utf8'), ts.ScriptTarget.Latest, true);
            function report(node, message) {
                const { line } = source.getLineAndCharacterOfPosition(node.getStart(source));
                problems.push(`${file}:${line + 1}: ${message}`);
            }
            function visit(node) {
                if (ts.isCallExpression(node)) {
                    const target = node.expression.getText(source);
                    if (target === 'test' || target === 'it') {
                        const matrix = uncheckedMatrix(node.arguments.at(-1)?.body);
                        if (matrix) report(matrix, 'assert the number of selected cases before iterating');
                    }
                    const reason = node.arguments[1];
                    if (pattern.startsWith('e2e/') && target === 'test.skip' && (!reason || ts.isStringLiteralLike(reason) && !reason.text.trim())) {
                        report(node, 'give the skipped scenario a reason');
                    }
                }
                ts.forEachChild(node, visit);
            }
            visit(source);
        }
    }
    return { files, problems };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    const { files, problems } = checkTestVacuity(process.cwd());
    if (problems.length) {
        console.error(problems.join('\n'));
        process.exitCode = 1;
    } else console.log(`Test vacuity: checked ${files} files.`);
}
