import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/u;
const NOT_AN_ENTRY = /\.(?:test|spec|test-support)\.[^./]+$|\.d\.ts$/u;
const APPLICATION_ENTRIES = /^(?:app\/|(?:instrumentation|instrumentation-client|proxy|middleware|next\.config)\.[^./]+$)/u;
const V2 = 'lib/ai-providers/v2';
const DISPATCH = `${V2}/official-provider-dispatch.ts`;
const OPENAI_ADAPTER = `${V2}/openai-responses-adapter.ts`;
const ANTHROPIC_ADAPTER = `${V2}/anthropic-messages-adapter.ts`;
const OPENAI_TRANSPORT = `${V2}/openai-responses-official-transport.ts`;
const ANTHROPIC_TRANSPORT = `${V2}/anthropic-messages-official-transport.ts`;
const BROKER = `${V2}/provider-secret-broker.ts`;
const BOUNDARY = 'lib/ai-provider-egress/provider-egress-boundary.ts';
const SETTINGS_OWNER = 'lib/ai-provider-egress/provider-egress-settings-store.ts';
const HOST = 'lib/ai-provider-egress/provider-egress-host.ts';
const SETTINGS_ROUTE = 'app/api/settings/ai/provider-egress/route.ts';
const DOSSIER_ROUTE = 'app/api/settings/ai/provider-egress/dossier-step-entries/route.ts';
const SEAM = `${V2}/official-provider-dispatch.test-support.ts`;
const ALLOWED_VALUE_IMPORTERS: Readonly<Record<string, readonly string[]>> = {
    [OPENAI_ADAPTER]: [DISPATCH, OPENAI_TRANSPORT],
    [ANTHROPIC_ADAPTER]: [ANTHROPIC_TRANSPORT, DISPATCH],
    [OPENAI_TRANSPORT]: [DISPATCH],
    [ANTHROPIC_TRANSPORT]: [DISPATCH],
    [BROKER]: [ANTHROPIC_ADAPTER, DISPATCH, OPENAI_ADAPTER],
    [DISPATCH]: [ANTHROPIC_ADAPTER, ANTHROPIC_TRANSPORT, `${V2}/document-synthesis-cloud-probe-composition.ts`, OPENAI_ADAPTER, OPENAI_TRANSPORT,
        BROKER, BOUNDARY],
    [BOUNDARY]: [HOST],
    [SETTINGS_OWNER]: [SETTINGS_ROUTE, HOST],
    [HOST]: [DOSSIER_ROUTE, SETTINGS_ROUTE],
    [SEAM]: [],
};
const PROVIDER_HOSTS = /api\.openai\.com|api\.anthropic\.com/u;
const NATIVE_BINDING_LOADS: readonly string[] = ['scripts/windows-launcher-bootstrap/index.mjs'];

const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, ROOT);
const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');
type Edge = Readonly<{ target: string; value: boolean }>;
type Scan = Readonly<{ edges: Edge[]; computed: number }>;

function typeOnlyImport(node: ts.ImportDeclaration): boolean {
    const clause = node.importClause;
    if (!clause) return false;
    if (clause.isTypeOnly) return true;
    return !clause.name && !!clause.namedBindings && ts.isNamedImports(clause.namedBindings)
        && clause.namedBindings.elements.length > 0 && clause.namedBindings.elements.every((element) => element.isTypeOnly);
}
function typeOnlyExport(node: ts.ExportDeclaration): boolean {
    return node.isTypeOnly || (!!node.exportClause && ts.isNamedExports(node.exportClause)
        && node.exportClause.elements.length > 0 && node.exportClause.elements.every((element) => element.isTypeOnly));
}
const NODE_MODULE = new Set(['module', 'node:module']);
const unwrap = (node: ts.Expression): ts.Expression => ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isTypeAssertionExpression(node)
    || ts.isSatisfiesExpression(node) || ts.isNonNullExpression(node) ? unwrap(node.expression) : node;

function scan(file: string, text: string, added: ReadonlySet<string> = new Set()): Scan {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.(?:tsx|jsx)$/u.test(file) ? ts.ScriptKind.TSX : undefined);
    const constants = new Map<string, ts.Expression | null>();
    const loaders = new Set<string>(['require']);
    const factories = new Set<string>(['createRequire']);
    const collect = (node: ts.Node) => {
        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer
            && (ts.getCombinedNodeFlags(node) & ts.NodeFlags.Const) !== 0) {
            constants.set(node.name.text, constants.has(node.name.text) ? null : node.initializer);
        }
        if (ts.isBindingElement(node) && ts.isIdentifier(node.name)) {
            const key = node.propertyName && (ts.isIdentifier(node.propertyName) || ts.isStringLiteralLike(node.propertyName)) ? node.propertyName.text : node.name.text;
            if (key === 'createRequire') factories.add(node.name.text);
            if (key === 'require') loaders.add(node.name.text);
        }
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier) && NODE_MODULE.has(node.moduleSpecifier.text)
            && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
            for (const element of node.importClause.namedBindings.elements) {
                if ((element.propertyName ?? element.name).text === 'createRequire') factories.add(element.name.text);
            }
        }
        ts.forEachChild(node, collect);
    };
    collect(source);
    const constant = (node: ts.Expression, depth = 0): string | null => {
        if (depth > 32) return null;
        const inner = unwrap(node);
        if (ts.isStringLiteralLike(inner)) return inner.text;
        if (ts.isBinaryExpression(inner) && inner.operatorToken.kind === ts.SyntaxKind.PlusToken) {
            const left = constant(inner.left, depth + 1), right = constant(inner.right, depth + 1);
            return left !== null && right !== null ? left + right : null;
        }
        if (ts.isTemplateExpression(inner)) {
            let value = inner.head.text;
            for (const span of inner.templateSpans) {
                const part = constant(span.expression, depth + 1);
                if (part === null) return null;
                value += part + span.literal.text;
            }
            return value;
        }
        if (ts.isIdentifier(inner)) {
            const initializer = constants.get(inner.text);
            return initializer ? constant(initializer, depth + 1) : null;
        }
        return null;
    };
    const memberName = (node: ts.Expression): string | null => {
        if (ts.isPropertyAccessExpression(node)) return node.name.text;
        return ts.isElementAccessExpression(node) ? constant(node.argumentExpression) : null;
    };
    const isFactory = (node: ts.Expression): boolean => {
        const inner = unwrap(node);
        return (ts.isIdentifier(inner) && factories.has(inner.text)) || memberName(inner) === 'createRequire';
    };
    const isLoader = (node: ts.Expression): boolean => {
        const inner = unwrap(node);
        if (ts.isIdentifier(inner)) return loaders.has(inner.text);
        if (memberName(inner) === 'require') return true;
        return ts.isCallExpression(inner) && isFactory(inner.expression);
    };
    const declaredName = (node: ts.Node) => ts.isIdentifier(node) && (
        ((ts.isVariableDeclaration(node.parent) || ts.isBindingElement(node.parent) || ts.isParameter(node.parent)
            || ts.isImportSpecifier(node.parent) || ts.isImportClause(node.parent) || ts.isNamespaceImport(node.parent)
            || ts.isFunctionDeclaration(node.parent) || ts.isPropertyAssignment(node.parent)) && node.parent.name === node)
        || (ts.isBindingElement(node.parent) && node.parent.propertyName === node)
        || (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node));
    let grown = true;
    while (grown) {
        grown = false;
        for (const [name, initializer] of constants) {
            if (!initializer) continue;
            if (!loaders.has(name) && isLoader(initializer)) { loaders.add(name); grown = true; }
            if (!factories.has(name) && isFactory(initializer)) { factories.add(name); grown = true; }
        }
    }
    const found: { specifier: string; value: boolean }[] = [];
    let computed = 0;
    const load = (argument: ts.Expression | undefined) => {
        const specifier = argument ? constant(argument) : null;
        if (specifier === null) computed += 1; else found.push({ specifier, value: true });
    };
    const declaresAlias = (node: ts.Node) => ts.isVariableDeclaration(node.parent) && node.parent.initializer === node
        && ts.isIdentifier(node.parent.name) && loaders.has(node.parent.name.text);
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) found.push({ specifier: node.moduleSpecifier.text, value: !typeOnlyImport(node) });
        else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) found.push({ specifier: node.moduleSpecifier.text, value: !typeOnlyExport(node) });
        else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
            found.push({ specifier: node.moduleReference.expression.text, value: !node.isTypeOnly });
        }
        if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isImportEqualsDeclaration(node) || ts.isTypeNode(node)) return;
        if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) load(node.arguments[0]);
        else if (ts.isCallExpression(node) && isLoader(node.expression)) {
            load(node.arguments[0]);
            const callee = unwrap(node.expression);
            if (ts.isCallExpression(callee)) node.arguments.forEach(visit);
            callee.forEachChild(visit);
            node.arguments.forEach(visit);
            return;
        } else if (ts.isExpression(node) && !ts.isCallExpression(node.parent) && isLoader(node) && !declaresAlias(node) && !declaredName(node)) {
            computed += 1;
            return;
        } else if (ts.isExpression(node) && ts.isCallExpression(node.parent) && node.parent.expression !== node && isLoader(node)) {
            computed += 1;
            return;
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    const host: ts.ModuleResolutionHost = { ...ts.sys, fileExists: (candidate) => added.has(relative(candidate)) || ts.sys.fileExists(candidate) };
    const edges = found.flatMap(({ specifier, value }) => {
        const resolved = ts.resolveModuleName(specifier, path.join(ROOT, file), config.options, host).resolvedModule?.resolvedFileName;
        return resolved && !resolved.includes(`${path.sep}node_modules${path.sep}`) ? [{ target: relative(resolved), value }] : [];
    });
    return { edges, computed };
}
const edgesOf = (file: string, text: string, added: ReadonlySet<string> = new Set()) => scan(file, text, added).edges;

const repositoryFiles = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter((file) => SOURCE.test(file) && fs.existsSync(path.join(ROOT, file)));
const repositoryScans = new Map(repositoryFiles.map((file) => [file, scan(file, fs.readFileSync(path.join(ROOT, file), 'utf8'))]));
const repositoryText = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function product(overlay: Readonly<Record<string, string>> = {}) {
    const scans = new Map(repositoryScans);
    const added = new Set(Object.keys(overlay));
    for (const [file, text] of Object.entries(overlay)) scans.set(file, scan(file, text, added));
    const from = (entries: string[]) => {
        const seen = new Set<string>();
        const pending = [...entries];
        while (pending.length) {
            const file = pending.pop()!;
            if (seen.has(file)) continue;
            seen.add(file);
            for (const edge of scans.get(file)?.edges ?? []) if (scans.has(edge.target) && !seen.has(edge.target)) pending.push(edge.target);
        }
        return seen;
    };
    const entries = [...scans.keys()].filter((file) => !NOT_AN_ENTRY.test(path.posix.basename(file)));
    const reachable = from(entries);
    const application = from(entries.filter((file) => APPLICATION_ENTRIES.test(file)));
    const importers = (target: string) => [...reachable].filter((file) => (scans.get(file)?.edges ?? []).some((edge) => edge.value && edge.target === target)).sort();
    const computedLoads = () => [...application].filter((file) => (scans.get(file)?.computed ?? 0) > 0).sort();
    const text = (file: string) => overlay[file] ?? repositoryText(file);
    return { reachable, importers, computedLoads, text };
}

test('adattatori, trasporti, broker, punto di invio, confine e proprietario delle impostazioni si importano come valore solo dai file ammessi, in tutto ciò che entra nel prodotto', () => {
    const { importers } = product();
    const actual = Object.fromEntries(Object.keys(ALLOWED_VALUE_IMPORTERS).map((target) => [target, importers(target)]));
    const expected = Object.fromEntries(Object.entries(ALLOWED_VALUE_IMPORTERS).map(([target, allowed]) => [target, [...allowed].sort()]));
    assert.deepEqual(actual, expected, 'Adattatori, trasporti e broker si usano solo da official-provider-dispatch, che lo usano solo il confine e la sonda sintetica: passa da createProviderEgressBoundary o da providerEgressHost. Le impostazioni dei provider si affermano solo dalla rotta dedicata.');
});

test('gli indirizzi dei provider compaiono solo nei trasporti ufficiali', () => {
    const { reachable, text } = product();
    assert.deepEqual([...reachable].filter((file) => PROVIDER_HOSTS.test(text(file))).sort(), [ANTHROPIC_TRANSPORT, OPENAI_TRANSPORT]);
});

test('il controllo segue alias, import dinamici, require, riesportazioni e distingue gli import di soli tipi', () => {
    const probe = `${V2}/probe-sintetica.ts`;
    for (const [source, value] of [
        ["import { executeOfficialProviderComposition } from '@/lib/ai-providers/v2/official-provider-dispatch';", true],
        ["const dispatch = await import('@/lib/ai-providers/v2/official-provider-dispatch');", true],
        ["const dispatch = require('./official-provider-dispatch');", true],
        ["export * from '../../ai-providers/v2/official-provider-dispatch';", true],
        ["import './official-provider-dispatch';", true],
        ["import dispatch = require('./official-provider-dispatch');", true],
        ["import { type OfficialProviderSources, isOfficialProviderTitle } from './official-provider-dispatch.ts';", true],
        ["import type { OfficialProviderSources } from './official-provider-dispatch.ts';", false],
        ["import { type OfficialProviderSources } from './official-provider-dispatch';", false],
        ["export type { OfficialProviderSources } from './official-provider-dispatch';", false],
    ] as const) assert.deepEqual(edgesOf(probe, source), [{ target: DISPATCH, value }], source);
});

test('un import non ammesso si vede da qualunque file e con qualunque nome, anche da file in radice, hooks o supporti di prova usati dal prodotto', () => {
    const cases: Readonly<Record<string, string>>[] = [
        { 'instrumentation.ts': `${repositoryText('instrumentation.ts')}\nexport async function zz() { return import('./lib/ai-providers/v2/official-provider-dispatch'); }\n` },
        { 'hooks/zz.ts': "export { executeOfficialProviderComposition as zz } from '@/lib/ai-providers/v2/official-provider-dispatch';\n" },
        { 'lib/zz.test-support.ts': "export * from './ai-providers/v2/official-provider-dispatch';\n", 'lib/zz.ts': "export * from './zz.test-support';\n" },
        { 'lib/zz.ts': "import { executeOpenAIResponsesV2 as run } from './ai-providers/v2/openai-responses-adapter';\nimport { createOpenAIResponsesOfficialHttpsTransport as make } from './ai-providers/v2/openai-responses-official-transport';\nexport const zz = [run, make];\n" },
        { 'plugins/zz.mjs': "export { createProviderSecretBrokerV2 } from '../lib/ai-providers/v2/provider-secret-broker.ts';\n" },
        { 'lib/zz.ts': "import { writeProviderEgressSettings as affirm } from './ai-provider-egress/provider-egress-settings-store';\nexport const zz = affirm;\n" },
        { 'scripts/zz.mjs': "const { createProviderEgressBoundary } = await import('../lib/ai-provider-egress/provider-egress-boundary.ts');\nexport default createProviderEgressBoundary;\n" },
        { 'lib/zz.ts': "export const zz = () => import(('./ai-provider-egress/provider-egress-settings-store'));\n" },
        { 'lib/zz.ts': "export const zz = () => import('./ai-provider-egress/provider-egress-settings-store' as string);\n" },
        { 'lib/zz.ts': "import { createRequire } from 'node:module';\nexport const zz = () => createRequire(process.cwd())('./ai-provider-egress/provider-egress-settings-store');\n" },
        { 'lib/zz.ts': "export const zz = () => module.require('./ai-provider-egress/provider-egress-settings-store');\n" },
        { 'app/api/test-support/zz/route.ts': "import { writeProviderEgressSettings } from '@/lib/ai-provider-egress/provider-egress-settings-store';\nexport const GET = () => writeProviderEgressSettings;\n" },
        { 'app/(zz).spec.d/route.ts': "import { writeProviderEgressSettings } from '@/lib/ai-provider-egress/provider-egress-settings-store';\nexport const GET = () => writeProviderEgressSettings;\n" },
        { 'instrumentation.ts': `${repositoryText('instrumentation.ts')}\nexport async function zz() { const owner = await import(('./lib/ai-provider-egress/provider-egress-settings-store')); return owner; }\n` },
        { 'lib/zz.ts': "import * as host from './ai-provider-egress/provider-egress-host';\nexport const zz = host;\n" },
    ];
    for (const overlay of cases) {
        const { importers } = product(overlay);
        const offenders = Object.entries(ALLOWED_VALUE_IMPORTERS).flatMap(([target, allowed]) => importers(target).filter((file) => !allowed.includes(file)));
        assert.ok(offenders.some((file) => file in overlay), JSON.stringify(Object.keys(overlay)));
    }
});

test('ogni forma con un percorso costante si risolve, comunque sia scritta', () => {
    const probe = `${V2}/probe-sintetica.ts`;
    for (const source of [
        "export const zz = () => import(('./official-provider-dispatch'));",
        "export const zz = () => import('./official-provider-dispatch' as string);",
        "export const zz = () => import(<string>'./official-provider-dispatch');",
        "export const zz = () => import(`./official-provider-dispatch`);",
        "export const zz = () => import('./official-' + 'provider-dispatch');",
        "export const zz = () => import(`./official-${'provider'}-dispatch`);",
        "const NAME = './official-provider-dispatch';\nexport const zz = () => import(NAME);",
        "import { createRequire } from 'node:module';\nexport const zz = () => createRequire(process.cwd())('./official-provider-dispatch');",
        "import { createRequire as make } from 'node:module';\nconst load = make(process.cwd());\nexport const zz = () => load('./official-provider-dispatch');",
        "import * as nodeModule from 'node:module';\nexport const zz = () => nodeModule.createRequire(process.cwd())('./official-provider-dispatch');",
        "export const zz = () => module.require('./official-provider-dispatch');",
        "export const zz = () => require(('./official-provider-dispatch'));",
        "const load = require;\nexport const zz = () => load('./official-provider-dispatch');",
        "export const zz = async () => { const { createRequire: make } = await import('node:module'); return make(process.cwd())('./official-provider-dispatch'); };",
        "export const zz = () => (globalThis as { require: NodeRequire })['require']('./official-provider-dispatch');",
        "const { require: load } = module;\nexport const zz = () => load('./official-provider-dispatch');",
        "export const zz = () => process.mainModule!.require('./official-provider-dispatch');",
    ]) assert.deepEqual(edgesOf(probe, source).filter((edge) => edge.target === DISPATCH), [{ target: DISPATCH, value: true }], source);
});

test('nei moduli dell’applicazione un caricamento con un percorso calcolato a runtime fallisce e chiede un import statico', () => {
    assert.deepEqual(product().computedLoads(), NATIVE_BINDING_LOADS, 'Nei moduli dell’applicazione un import o un require ha un percorso costante: scrivi un import statico. Fa eccezione solo il binding nativo .node del bootstrap Windows.');
    for (const overlay of [
        { 'lib/zz.ts': "const name = ['provider-egress', 'settings-store'].join('-');\nexport const zz = () => import(`./ai-provider-egress/${name}`);\n", 'app/zz/page.tsx': "import { zz } from '@/lib/zz';\nexport default function Page() { void zz; return null; }\n" },
        { 'lib/zz.ts': "import path from 'node:path';\nexport const zz = () => import(path.join('./ai-provider-egress', 'provider-egress-settings-store'));\n", 'instrumentation.ts': `${repositoryText('instrumentation.ts')}\nexport { zz } from './lib/zz';\n` },
        { 'app/api/zz/route.ts': "export const GET = (request: Request) => import(new URL(request.url).searchParams.get('m')!);\n" },
        { 'app/api/zz/route.ts': "const load = [require][0];\nexport const GET = () => load('@/lib/ai-provider-egress/provider-egress-settings-store');\n" },
        { 'app/api/zz/route.ts': "export const GET = () => require.call(null, '@/lib/ai-provider-egress/provider-egress-settings-store');\n" },
        { 'proxy.ts': `${repositoryText('proxy.ts')}\nexport const zz = (name: string) => module.require(name);\n` },
    ] as Readonly<Record<string, string>>[]) {
        const computed = product(overlay).computedLoads();
        assert.ok(computed.some((file) => file in overlay), JSON.stringify(Object.keys(overlay)));
    }
});
