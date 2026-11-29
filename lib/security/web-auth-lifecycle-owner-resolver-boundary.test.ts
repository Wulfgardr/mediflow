import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { readFileSync, readdirSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import ts from 'typescript';

const ROOT = fileURLToPath(new URL('../../', import.meta.url));
const OWNER_STEM = ['web-auth-life', 'cycle-owner'].join('');
const PACKAGE = `@mediflow/${OWNER_STEM}`;
const PACKAGE_SOURCE_MANIFEST = `packages/${OWNER_STEM}/package.json`;
const PROFILE_CONTRACTS_MANIFEST = 'packages/patient-profile-contracts/package.json';
const SYNTHETIC_PLUGIN_MANIFEST = 'plugins/mediflow-synthetic/package.json';
const CHAT_DEMO_PLUGIN_MANIFEST = 'plugins/mediflow-chat-demo/package.json';
const D1A = `lib/security/${OWNER_STEM}-boundary.test.ts`;
const D1B = `lib/security/${OWNER_STEM}-resolver-boundary.test.ts`;
const PRODUCER = 'lib/security/web-auth-next-producer-boundary.test.ts';
const H1_MATRIX = 'lib/security/server-auth.test.ts';
const GUARD_SCRIPT = `check:${OWNER_STEM}-boundary`;
const GUARD_COMMAND = `node scripts/run-strip-types.mjs --test --test-concurrency=1 ${D1A} ${PRODUCER} ${D1B} ${H1_MATRIX}`;
// ADR 0128 / 066dd104c: freeze the resolver projection and reviewed trace closure.
// Aliases and owner delivery stay guarded independently of standalone tracing additions.
// Reviewed 2026-10-16: 25 MiB prosthetic originals, three traced modules, runtime-twin-086 tool removed.
const NEXT_RESOLVER_AST_SHA256 = '16cb76647592804ab24f34c014918503f3d26d8ba8b408bc5f5fb0129c2be5dc';
const REVIEWED_TRACE_FILES = {
    'scripts/anydoc-desktop-renderer-trace.mjs': '786ff72eaa6d8e35cf108e58fd23a675cba4e40b28dd5d2343ab831a41782723',
    'scripts/anydoc-pdf-renderer-profiles.json': 'e18c156831781d8324331d37b71c0f702165d731b77d2bf719c499d3267a75bf',
};
const OWNER_DELIVERY_GLOB = `./node_modules/${PACKAGE}/**/*`;
const EXPECTED_TSCONFIG_RESOLVER = {
    extends: null, moduleResolution: 'bundler', baseUrl: null, paths: { '@/*': ['./*'] }, rootDirs: null,
    moduleSuffixes: null, customConditions: null,
};
const EXPECTED_SCRIPTS = {
    [`pre${GUARD_SCRIPT}`]: null,
    [GUARD_SCRIPT]: GUARD_COMMAND,
    [`post${GUARD_SCRIPT}`]: null,
    predev: 'node scripts/node-runtime-contract.mjs verify',
    dev: 'node scripts/node-runtime-contract.mjs verify && next dev --turbopack --hostname 127.0.0.1 --port 3000', postdev: null,
    prebuild: 'node scripts/build-input-metadata.mjs --source . && node scripts/node-runtime-contract.mjs verify', build: 'node scripts/build-source-runtime.mjs',
    postbuild: 'node scripts/node-runtime-contract.mjs write-standalone-manifest && node scripts/check-standalone-runtime-bundle.mjs && node scripts/source-runtime.mjs prepare',
    prestart: 'node scripts/node-runtime-contract.mjs verify-node',
    start: 'node scripts/node-runtime-contract.mjs verify-node && node scripts/source-runtime.mjs web',
    poststart: null,
};
type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
type PackageJson = Record<string, unknown>;
const digest = (value: string) => createHash('sha256').update(value).digest('hex');
const canonical = (value: Json): string => JSON.stringify(value && typeof value === 'object' && !Array.isArray(value)
    ? Object.fromEntries(Object.entries(value).sort(([left], [right]) => left.localeCompare(right))
        .map(([key, item]) => [key, JSON.parse(canonical(item))]))
    : Array.isArray(value) ? value.map((item) => JSON.parse(canonical(item))) : value);
const parsedTypeScript = (file: string, source: string) =>
    ts.createSourceFile(file, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
const propertyName = (node: ts.PropertyName): string | null =>
    ts.isIdentifier(node) || ts.isStringLiteral(node) ? node.text : null;
const nextConfigObject = (tree: ts.SourceFile): ts.ObjectLiteralExpression | null => {
    for (const statement of tree.statements) {
        if (!ts.isVariableStatement(statement)) continue;
        for (const declaration of statement.declarationList.declarations) {
            if (ts.isIdentifier(declaration.name) && declaration.name.text === 'nextConfig'
                && declaration.initializer && ts.isObjectLiteralExpression(declaration.initializer)) {
                return declaration.initializer;
            }
        }
    }
    return null;
};
const resolverProjection = (tree: ts.SourceFile): string => {
    const transformed = ts.transform(tree, [(context) => (root) => {
        const visit: ts.Visitor = (node) => {
            if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'nextConfig'
                && node.initializer && ts.isObjectLiteralExpression(node.initializer)) {
                const initializer = ts.factory.updateObjectLiteralExpression(node.initializer,
                    node.initializer.properties.filter((property) => !(ts.isPropertyAssignment(property)
                        && propertyName(property.name) === 'outputFileTracingIncludes')));
                return ts.factory.updateVariableDeclaration(
                    node, node.name, node.exclamationToken, node.type, initializer,
                );
            }
            return ts.visitEachChild(node, visit, context);
        };
        return ts.visitNode(root, visit) as ts.SourceFile;
    }]);
    try {
        return ts.createPrinter({ removeComments: true }).printFile(transformed.transformed[0] as ts.SourceFile);
    } finally {
        transformed.dispose();
    }
};
const nextResolverErrors = (source: string): string[] => {
    const tree = parsedTypeScript('next.config.ts', source) as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] };
    if (tree.parseDiagnostics.length > 0) return ['next:parse'];
    return digest(resolverProjection(tree)) === NEXT_RESOLVER_AST_SHA256 ? [] : ['next:ast'];
};
const nextDeliveryErrors = (source: string): string[] => {
    const tree = parsedTypeScript('next.config.ts', source) as ts.SourceFile & { parseDiagnostics: readonly ts.Diagnostic[] };
    if (tree.parseDiagnostics.length > 0) return ['next:parse'];
    const config = nextConfigObject(tree);
    const tracing = config?.properties.filter((property): property is ts.PropertyAssignment =>
        ts.isPropertyAssignment(property) && propertyName(property.name) === 'outputFileTracingIncludes') ?? [];
    if (tracing.length !== 1 || !ts.isObjectLiteralExpression(tracing[0]!.initializer)) return ['next:delivery'];
    const routes = tracing[0]!.initializer.properties.filter((property): property is ts.PropertyAssignment =>
        ts.isPropertyAssignment(property) && propertyName(property.name) === '/*');
    if (routes.length !== 1 || !ts.isArrayLiteralExpression(routes[0]!.initializer)) return ['next:delivery'];
    const ownerEntries = routes[0]!.initializer.elements.filter((element) =>
        ts.isStringLiteral(element) && element.text.includes(PACKAGE));
    return ownerEntries.length === 1 && ts.isStringLiteral(ownerEntries[0]!)
        && ownerEntries[0]!.text === OWNER_DELIVERY_GLOB ? [] : ['next:delivery'];
};
const nextConfigErrors = (source: string): string[] => [
    ...nextResolverErrors(source),
    ...nextDeliveryErrors(source),
];
const tsconfigErrors = (source: string): string[] => {
    const parsed = ts.parseConfigFileTextToJson('tsconfig.json', source);
    if (parsed.error || !parsed.config || typeof parsed.config !== 'object') return ['tsconfig:parse'];
    const config = parsed.config as Record<string, unknown>;
    const compiler = (config.compilerOptions ?? {}) as Record<string, Json>;
    const projection = {
        extends: (config.extends as Json | undefined) ?? null,
        moduleResolution: compiler.moduleResolution ?? null, baseUrl: compiler.baseUrl ?? null,
        paths: compiler.paths ?? null, rootDirs: compiler.rootDirs ?? null,
        moduleSuffixes: compiler.moduleSuffixes ?? null, customConditions: compiler.customConditions ?? null,
    };
    return canonical(projection) === canonical(EXPECTED_TSCONFIG_RESOLVER) ? [] : ['tsconfig:resolver'];
};
const buildTsconfigErrors = (source: string): string[] => {
    const parsed = ts.parseConfigFileTextToJson('tsconfig.build.json', source);
    if (parsed.error || !parsed.config || typeof parsed.config !== 'object') return ['tsconfig-build:parse'];
    const inherited = Object.fromEntries(Object.entries(parsed.config as Record<string, Json>)
        .filter(([key]) => key !== 'include' && key !== 'exclude'));
    return canonical(inherited) === canonical({ extends: './tsconfig.json' }) ? [] : ['tsconfig-build:resolver'];
};
const packageErrors = (value: PackageJson): string[] => {
    const scripts = (value.scripts ?? {}) as Record<string, unknown>;
    const scriptProjection = Object.fromEntries(Object.keys(EXPECTED_SCRIPTS).map((key) => [key, scripts[key] ?? null]));
    const resolverProjection = Object.fromEntries(['imports', 'exports', 'browser'].map((key) => [key, value[key] ?? null]));
    const errors: string[] = [];
    if (canonical(scriptProjection as Json) !== canonical(EXPECTED_SCRIPTS)) errors.push('package:scripts');
    if (canonical(resolverProjection as Json) !== canonical({ imports: null, exports: null, browser: null })) errors.push('package:resolver');
    return errors;
};
const ignoredDirectory = (name: string) => name === '.git' || name === 'node_modules' || name === 'coverage'
    || name === '.turbo' || name.startsWith('.next');
const repositoryFiles = (root: string): string[] => {
    const walk = (directory: string): string[] => readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
        const absolute = path.join(directory, entry.name);
        return entry.isDirectory() && !ignoredDirectory(entry.name) ? walk(absolute) : entry.isDirectory() ? [] : [absolute];
    });
    return walk(root).map((file) => path.relative(root, file));
};
const inventoryErrors = (files: readonly string[]): string[] => {
    const normalized = files.map((file) => file.replaceAll(path.sep, '/')).filter((file) =>
        !file.split('/').slice(0, -1).some(ignoredDirectory));
    const nextConfigs = normalized.filter((file) => /^next\.config\.[^/]+$/u.test(path.basename(file))).sort();
    const packages = normalized.filter((file) => path.basename(file) === 'package.json').sort();
    const alternates = normalized.filter((file) => /^jsconfig(?:\..+)?\.json$/u.test(path.basename(file))
        || /^babel\.config\./u.test(path.basename(file)) || /^\.babelrc(?:\.|$)/u.test(path.basename(file)));
    const errors: string[] = [];
    if (canonical(nextConfigs) !== canonical(['next.config.ts'])) errors.push('inventory:next-config');
    // Exact reviewed packages only (ADR0151/0152 include the pure profile contracts);
    // synthetic isolation grants no resolver exemption.
    const reviewedPackages = [
        ['package.json'],
        ['package.json', PACKAGE_SOURCE_MANIFEST],
        ['package.json', SYNTHETIC_PLUGIN_MANIFEST],
        ['package.json', PACKAGE_SOURCE_MANIFEST, SYNTHETIC_PLUGIN_MANIFEST],
    ].flatMap((inventory) => [inventory, [...inventory, PROFILE_CONTRACTS_MANIFEST]])
        .flatMap((inventory) => [inventory, [...inventory, CHAT_DEMO_PLUGIN_MANIFEST]]);
    if (!reviewedPackages.map((inventory) => canonical(inventory.sort())).includes(canonical(packages)))
        errors.push('inventory:package');
    if (alternates.length > 0) errors.push('inventory:alternate-resolver');
    return errors;
};

const liveNext = readFileSync(path.join(ROOT, 'next.config.ts'), 'utf8');
const liveTsconfig = readFileSync(path.join(ROOT, 'tsconfig.json'), 'utf8');
const liveBuildTsconfig = readFileSync(path.join(ROOT, 'tsconfig.build.json'), 'utf8');
const livePackage = JSON.parse(readFileSync(path.join(ROOT, 'package.json'), 'utf8')) as PackageJson;
const liveFiles = repositoryFiles(ROOT);

test('freezes the sole comment-insensitive Next resolver surface', () => {
    // read source only; never execute the build helper while checking its closure.
    for (const [file, expected] of Object.entries(REVIEWED_TRACE_FILES)) {
        assert.equal(digest(readFileSync(path.join(ROOT, file), 'utf8')), expected, file);
    }
    assert.deepEqual(nextConfigErrors(liveNext), []);
    assert.deepEqual(nextConfigErrors(`// synthetic comment\n${liveNext.replace('config.resolve.alias.canvas = false;',
        'config.resolve.alias.canvas = false; /* neutral existing alias */')}`), []);
    const webpackMarker = 'config.resolve.alias.canvas = false;';
    const hostile = [
        `config.resolve.alias['${PACKAGE}'] = './owner-shim'; ${webpackMarker}`,
        `const key='@mediflow/'+'web-auth-life'+'cycle-owner';config.resolve.alias[key]='./owner-shim';${webpackMarker}`,
        `config.resolve.alias={...config.resolve.alias,'${PACKAGE}':'./owner-shim',canvas:false};`,
        `const ownerAliases={'${PACKAGE}':'./owner-shim'};config.resolve.alias={...config.resolve.alias,...ownerAliases};`,
        `new ResolverAliasPlugin({'${PACKAGE}':'./owner-shim'}).apply(config);${webpackMarker}`,
        `applyOwnerAlias(config);${webpackMarker}`,
    ];
    for (const replacement of hostile) assert.notDeepEqual(nextConfigErrors(liveNext.replace(webpackMarker, replacement)), []);
    assert.notDeepEqual(nextConfigErrors(`import {applyOwnerAlias} from './alias-helper';\n${liveNext.replace(
        webpackMarker, hostile.at(-1)!)}`), []);
    assert.notDeepEqual(nextConfigErrors(liveNext.replace('turbopack: {},',
        `turbopack:{resolveAlias:{'${PACKAGE}':'./owner-shim'}},`)), []);
    assert.notDeepEqual(nextConfigErrors(liveNext.replace(OWNER_DELIVERY_GLOB,
        `./node_modules/${PACKAGE}/index.js`)), []);
});

test('freezes canonical TypeScript and package resolver projections', () => {
    assert.deepEqual(tsconfigErrors(liveTsconfig), []);
    assert.deepEqual(buildTsconfigErrors(liveBuildTsconfig), []);
    const buildConfig = JSON.parse(liveBuildTsconfig) as Record<string, Json>;
    for (const mutation of [
        { extends: './tsconfig.typecheck.json' },
        { compilerOptions: { moduleResolution: 'node' } },
        { references: [{ path: './tsconfig.typecheck.json' }] },
    ]) {
        assert.deepEqual(buildTsconfigErrors(JSON.stringify({ ...buildConfig, ...mutation })), ['tsconfig-build:resolver']);
    }
    assert.deepEqual(tsconfigErrors(`// order and whitespace are neutral\n${JSON.stringify({ compilerOptions: {
        paths: { '@/*': ['./*'] }, moduleResolution: 'bundler' }, include: [] }, null, 4)}`), []);
    for (const mutation of [
        { paths: { '@/*': ['./*'], [PACKAGE]: ['./owner-shim'] } }, { baseUrl: '.' }, { rootDirs: ['.', './owner-shim'] },
        { moduleSuffixes: ['.owner', ''] }, { customConditions: ['owner'] },
    ]) {
        const parsed = JSON.parse(liveTsconfig) as { compilerOptions: Record<string, unknown> };
        Object.assign(parsed.compilerOptions, mutation);
        assert.notDeepEqual(tsconfigErrors(JSON.stringify(parsed)), []);
    }
    assert.notDeepEqual(tsconfigErrors(JSON.stringify({ ...JSON.parse(liveTsconfig), extends: './owner-tsconfig.json' })), []);
    assert.deepEqual(packageErrors(livePackage), []);
    for (const [key, expected] of Object.entries(EXPECTED_SCRIPTS)) assert.notDeepEqual(packageErrors({ ...livePackage,
        scripts: { ...(livePackage.scripts as object), [key]: expected === null ? 'node synthetic-hook.mjs' : `${expected} && node synthetic-hook.mjs` } }), []);
    const reorderedScripts = Object.fromEntries(Object.entries(EXPECTED_SCRIPTS).reverse());
    assert.deepEqual(packageErrors(JSON.parse(JSON.stringify({ scripts: reorderedScripts, name: 'synthetic' }, null, 4))), []);
    for (const key of ['imports', 'exports', 'browser']) assert.notDeepEqual(packageErrors({ scripts: EXPECTED_SCRIPTS,
        [key]: { [PACKAGE]: './owner-shim' } }), []);
});

test('denies alternate resolver files, nested packages, and loss of the combined guard', () => {
    assert.deepEqual(inventoryErrors(liveFiles), []);
    const baseline = ['next.config.ts', 'package.json'];
    assert.deepEqual(inventoryErrors([...baseline, PACKAGE_SOURCE_MANIFEST]), []);
    for (const file of ['next.config.js', 'next.config.mjs', 'jsconfig.json', '.babelrc', 'babel.config.cjs',
        'lib/security/package.json']) assert.notDeepEqual(inventoryErrors([...baseline, file]), [], file);
    assert.deepEqual(inventoryErrors([...baseline, 'node_modules/dep/package.json', '.next/cache/package.json']), []);
    assert.notDeepEqual(packageErrors({ ...livePackage, scripts: { ...(livePackage.scripts as object),
        [`pre${GUARD_SCRIPT}`]: `node synthetic-replace.mjs ${D1B} noop`,
        [`post${GUARD_SCRIPT}`]: `node synthetic-restore.mjs ${D1B}` } }), []);
    assert.notDeepEqual(packageErrors({ ...livePackage, scripts: { ...(livePackage.scripts as object),
        [GUARD_SCRIPT]: `node scripts/run-strip-types.mjs --test ${D1A}` } }), []);
});

test('allows only the reviewed synthetic, chat-demo and profile packages alongside either owner-package inventory', () => {
    for (const ownerFiles of [[], [PACKAGE_SOURCE_MANIFEST], [PROFILE_CONTRACTS_MANIFEST],
        [PACKAGE_SOURCE_MANIFEST, PROFILE_CONTRACTS_MANIFEST]]) {
        for (const pluginFiles of [[], [SYNTHETIC_PLUGIN_MANIFEST], [CHAT_DEMO_PLUGIN_MANIFEST],
            [SYNTHETIC_PLUGIN_MANIFEST, CHAT_DEMO_PLUGIN_MANIFEST]]) {
            const baseline = ['next.config.ts', 'package.json', ...ownerFiles, ...pluginFiles];
            assert.deepEqual(inventoryErrors(baseline), [], baseline.join(', '));
            for (const file of ['plugins/package.json', 'plugins/mediflow/package.json',
                'plugins/mediflow-synthetic-copy/package.json', 'plugins/mediflow-synthetic/src/package.json',
                'plugins/mediflow-synthetic/owner-shim/package.json', 'packages/mediflow-synthetic/package.json',
                'plugins/mediflow-chat-demo-copy/package.json', 'plugins/mediflow-chat-demo/src/package.json',
                'plugins/mediflow-chat-demo/owner-shim/package.json', 'packages/mediflow-chat-demo/package.json',
                'plugins/mediflow-chat-demo/test/reference-host/package.json',
                'tmp-chat-reference/package.json',
                'plugins/mediflow-chat-demo/.local/package.json',
                'plugins/mediflow-chat-demo/.local/owner-shim/package.json',
                'packages/patient-profile-contracts-copy/package.json', 'packages/patient-profile-contracts/src/package.json',
                'packages/patient-profile-contracts/owner-shim/package.json', 'lib/security/package.json']) {
                assert.deepEqual(inventoryErrors([...baseline, file]), ['inventory:package'], file);
            }
            for (const directory of ['plugins/mediflow-synthetic', 'plugins/mediflow-chat-demo',
                'packages/patient-profile-contracts']) {
                for (const name of ['next.config.ts', 'next.config.js', 'next.config.mjs',
                    'jsconfig.json', 'jsconfig.owner.json', 'babel.config.cjs', '.babelrc', '.babelrc.json']) {
                    const error = name.startsWith('next.config.') ? 'inventory:next-config' : 'inventory:alternate-resolver';
                    const file = `${directory}/${name}`;
                    assert.deepEqual(inventoryErrors([...baseline, file]), [error], file);
                }
            }
        }
    }
});
