import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import ts from 'typescript';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../..');
const SOURCE = /\.(?:ts|tsx|mts|cts|mjs|cjs|js|jsx)$/u;
const NOT_AN_ENTRY = /\.(?:test|spec)\.|test-support|\.d\.ts$/u;
const V2 = 'lib/ai-providers/v2';
const DISPATCH = `${V2}/official-provider-dispatch.ts`;
const OPENAI_ADAPTER = `${V2}/openai-responses-adapter.ts`;
const ANTHROPIC_ADAPTER = `${V2}/anthropic-messages-adapter.ts`;
const OPENAI_TRANSPORT = `${V2}/openai-responses-official-transport.ts`;
const ANTHROPIC_TRANSPORT = `${V2}/anthropic-messages-official-transport.ts`;
const BROKER = `${V2}/provider-secret-broker.ts`;
const BOUNDARY = 'lib/ai-provider-egress/provider-egress-boundary.ts';
const SETTINGS_OWNER = 'lib/ai-provider-egress/provider-egress-settings-store.ts';
const ALLOWED_VALUE_IMPORTERS: Readonly<Record<string, readonly string[]>> = {
    [OPENAI_ADAPTER]: [DISPATCH, OPENAI_TRANSPORT],
    [ANTHROPIC_ADAPTER]: [ANTHROPIC_TRANSPORT, DISPATCH],
    [OPENAI_TRANSPORT]: [DISPATCH],
    [ANTHROPIC_TRANSPORT]: [DISPATCH],
    [BROKER]: [ANTHROPIC_ADAPTER, DISPATCH, OPENAI_ADAPTER],
    [DISPATCH]: [ANTHROPIC_ADAPTER, ANTHROPIC_TRANSPORT, `${V2}/document-synthesis-cloud-probe-composition.ts`, OPENAI_ADAPTER, OPENAI_TRANSPORT,
        BROKER, BOUNDARY],
    [BOUNDARY]: ['lib/ai-provider-egress/provider-egress-host.ts'],
    [SETTINGS_OWNER]: ['app/api/settings/ai/provider-egress/route.ts', 'lib/ai-provider-egress/provider-egress-host.ts'],
};
const PROVIDER_HOSTS = /api\.openai\.com|api\.anthropic\.com/u;

const config = ts.parseJsonConfigFileContent(ts.readConfigFile(path.join(ROOT, 'tsconfig.json'), ts.sys.readFile).config, ts.sys, ROOT);
const relative = (file: string) => path.relative(ROOT, file).split(path.sep).join('/');
type Edge = Readonly<{ target: string; value: boolean }>;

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

function edgesOf(file: string, text: string, added: ReadonlySet<string> = new Set()): Edge[] {
    const source = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, true, /\.(?:tsx|jsx)$/u.test(file) ? ts.ScriptKind.TSX : undefined);
    const found: { specifier: string; value: boolean }[] = [];
    const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteralLike(node.moduleSpecifier)) found.push({ specifier: node.moduleSpecifier.text, value: !typeOnlyImport(node) });
        else if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteralLike(node.moduleSpecifier)) found.push({ specifier: node.moduleSpecifier.text, value: !typeOnlyExport(node) });
        else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference) && ts.isStringLiteralLike(node.moduleReference.expression)) {
            found.push({ specifier: node.moduleReference.expression.text, value: !node.isTypeOnly });
        } else if (ts.isCallExpression(node) && node.arguments.length >= 1 && ts.isStringLiteralLike(node.arguments[0])
            && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
            found.push({ specifier: node.arguments[0].text, value: true });
        }
        ts.forEachChild(node, visit);
    };
    visit(source);
    const host: ts.ModuleResolutionHost = { ...ts.sys, fileExists: (candidate) => added.has(relative(candidate)) || ts.sys.fileExists(candidate) };
    return found.flatMap(({ specifier, value }) => {
        const resolved = ts.resolveModuleName(specifier, path.join(ROOT, file), config.options, host).resolvedModule?.resolvedFileName;
        return resolved && !resolved.includes(`${path.sep}node_modules${path.sep}`) ? [{ target: relative(resolved), value }] : [];
    });
}

const repositoryFiles = execFileSync('git', ['ls-files', '-co', '--exclude-standard', '-z'], { cwd: ROOT, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 })
    .split('\0').filter((file) => SOURCE.test(file) && fs.existsSync(path.join(ROOT, file)));
const repositoryEdges = new Map(repositoryFiles.map((file) => [file, edgesOf(file, fs.readFileSync(path.join(ROOT, file), 'utf8'))]));
const repositoryText = (file: string) => fs.readFileSync(path.join(ROOT, file), 'utf8');

function product(overlay: Readonly<Record<string, string>> = {}) {
    const edges = new Map(repositoryEdges);
    const added = new Set(Object.keys(overlay));
    for (const [file, text] of Object.entries(overlay)) edges.set(file, edgesOf(file, text, added));
    const reachable = new Set<string>();
    const pending = [...edges.keys()].filter((file) => !NOT_AN_ENTRY.test(file));
    while (pending.length) {
        const file = pending.pop()!;
        if (reachable.has(file)) continue;
        reachable.add(file);
        for (const edge of edges.get(file) ?? []) if (edges.has(edge.target) && !reachable.has(edge.target)) pending.push(edge.target);
    }
    const importers = (target: string) => [...reachable].filter((file) => (edges.get(file) ?? []).some((edge) => edge.value && edge.target === target)).sort();
    const text = (file: string) => overlay[file] ?? repositoryText(file);
    return { reachable, importers, text };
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
    ];
    for (const overlay of cases) {
        const { importers } = product(overlay);
        const offenders = Object.entries(ALLOWED_VALUE_IMPORTERS).flatMap(([target, allowed]) => importers(target).filter((file) => !allowed.includes(file)));
        assert.ok(offenders.some((file) => file in overlay), JSON.stringify(Object.keys(overlay)));
    }
});
