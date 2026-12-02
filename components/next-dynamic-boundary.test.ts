import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import ts from 'typescript';

const ROOTS = ['app', 'components', 'lib'];

function sources(dir: string): string[] {
    return readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
        const path = join(dir, entry.name);
        if (entry.isDirectory()) return entry.name === 'node_modules' ? [] : sources(path);
        return /\.tsx?$/u.test(entry.name) && !/\.test\.tsx?$/u.test(entry.name) ? [path] : [];
    });
}

export function dynamicCallsWithoutOwnBoundary(file: string, text: string): string[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, file.endsWith('x') ? ts.ScriptKind.TSX : ts.ScriptKind.TS);
    const local = source.statements.flatMap(statement => ts.isImportDeclaration(statement)
        && ts.isStringLiteral(statement.moduleSpecifier) && statement.moduleSpecifier.text === 'next/dynamic'
        && statement.importClause?.name ? [statement.importClause.name.text] : []);
    const missing: string[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && local.includes(node.expression.text)) {
            const options = node.arguments[1];
            const hasLoading = options !== undefined && ts.isObjectLiteralExpression(options)
                && options.properties.some(property => property.name !== undefined && ts.isIdentifier(property.name) && property.name.text === 'loading');
            if (!hasLoading) missing.push(`${file}:${source.getLineAndCharacterOfPosition(node.getStart()).line + 1}`);
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    return missing;
}

test('ogni next/dynamic ha un confine Suspense proprio e non sospende la pagina che lo contiene', () => {
    const missing = ROOTS.flatMap(sources).flatMap(file => dynamicCallsWithoutOwnBoundary(file, readFileSync(file, 'utf8')));
    assert.deepEqual(missing, [], 'Passa { loading: () => null } (o un segnaposto) come secondo argomento di dynamic().');
});

test('il controllo riconosce una chiamata senza loading e accetta quella con loading', () => {
    const header = "import dynamic from 'next/dynamic';\n";
    assert.deepEqual(dynamicCallsWithoutOwnBoundary('x.tsx', `${header}const A = dynamic(() => import('./a'));`), ['x.tsx:2']);
    assert.deepEqual(dynamicCallsWithoutOwnBoundary('x.tsx', `${header}const A = dynamic(() => import('./a'), { loading: () => null });`), []);
    assert.deepEqual(dynamicCallsWithoutOwnBoundary('x.tsx', `import lazyLoad from 'next/dynamic';\nconst A = lazyLoad(() => import('./a'));`), ['x.tsx:2']);
});
