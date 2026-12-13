import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ts from 'typescript';

function entryListReads(path: string) {
    const file = new URL(path, import.meta.url);
    const source = ts.createSourceFile(file.pathname, readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const reads: { query: string; rejects: boolean }[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression) && node.expression.name.text === 'toArray') {
            const query = node.expression.expression;
            if (ts.isCallExpression(query) && query.expression.getText(source) === 'db.entries.query') {
                const options = node.arguments[0];
                reads.push({ query: query.getText(source), rejects: Boolean(options && ts.isObjectLiteralExpression(options)
                    && options.properties.some(property => ts.isPropertyAssignment(property)
                        && property.name.getText(source) === 'rejectAuthUnavailable'
                        && property.initializer.kind === ts.SyntaxKind.TrueKeyword)) });
            }
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return reads;
}

test('the sheet diary under the entry surface explicitly rejects unavailable authenticated lists', () => {
    const sheet = readFileSync(new URL('../app/patients/[id]/modules/page.tsx', import.meta.url), 'utf8');
    assert.ok(sheet.includes("readPatientSection(id, 'diary')"));
    const diary = entryListReads('./patient-opening.ts');
    assert.deepEqual(diary, [{ query: 'db.entries.query({ patientId: id, includeDeleted: true })', rejects: true }]);
});

test('the entry surface read-back never treats an unavailable list as empty', () => {
    const composer = entryListReads('../components/patient-entry-composer.tsx');
    assert.ok(composer.length > 0);
    assert.deepEqual(composer.filter(read => !read.rejects), []);
});
