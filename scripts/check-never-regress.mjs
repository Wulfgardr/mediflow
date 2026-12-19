#!/usr/bin/env node

import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
import ts from 'typescript';
import { validateHtmlSinkSource } from './html-sink-guard.mjs';
import { repositoryBrowserLaunchFindings } from './browser-launch-guard.mjs';
import { NEVER_REGRESS_ALLOWLIST } from './never-regress-allowlist.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

const RUNTIME_ROOTS = ['app', 'lib', 'native'];
const HTML_SINK_ROOTS = [...RUNTIME_ROOTS, 'components', 'hooks', 'packages', 'plugins'];
const HTML_SINK_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.mts', '.cjs', '.cts']);
const RUNTIME_EXTENSIONS = new Set(['.ts', '.tsx', '.js', '.jsx', '.mjs', '.swift']);
const SKIPPED_DIRS = new Set([
    '.git',
    '.next',
    '.next-e2e',
    '.next-e2e-smart-import',
    'node_modules',
    'Build',
    '.build',
    'DerivedData',
    'dist',
    'out',
    'coverage',
]);
const LOCAL_HOSTS = new Set(['127.0.0.1', 'localhost', '::1', '0.0.0.0', 'host.docker.internal']);
const TELEMETRY_PACKAGES = [
    '@sentry/browser',
    '@sentry/nextjs',
    '@sentry/react',
    '@amplitude/analytics-browser',
    '@segment/analytics-next',
    'analytics-node',
    'mixpanel-browser',
    'posthog-js',
    'rudder-sdk-js',
];

const AGENT_ROUTE_ROOT = 'app/api/agent/v1';
const AGENT_CHANNEL_MODULE = '@/lib/security/agent-channel';
const AGENT_CHANNEL_GUARD = 'withAuthenticatedAgentTransaction';
const AGENT_OPERATION_MODULES = new Set(['@/lib/agent-cassette-store', '@/lib/agent-visit-confirmation', '@/lib/security/desktop-chat-owner-port']);
const AGENT_OPERATION_ERRORS = new Set(['AgentCassetteDenied']);
const AGENT_NEUTRAL_MODULES = new Set([
    'zod',
    '@/lib/db-server',
    '@/lib/agent-registration-store',
    '@/lib/agent-mandate-store',
    '@/lib/agent-pairing-store',
    '@/lib/agent-cassette-contract',
    '@/lib/agent-cassette-crypto',
    '@/lib/agent-visit-confirmation-contract',
    '@/lib/native-network-json-body',
    '@/lib/security/agent-unlock-session',
    '@/lib/security/desktop-chat-agent-http',
    AGENT_CHANNEL_MODULE,
]);
const AGENT_OPERATION_FREE_READS = new Set([`${AGENT_ROUTE_ROOT}/context/route.ts`]);

const findings = [];

if (process.argv[1] && path.resolve(process.argv[1]) === __filename) main();

function main() {
    const runtimeFiles = collectRuntimeFiles();
    runCredentialLiteralChecks(runtimeFiles);
    runExternalUrlChecks(runtimeFiles);
    runTelemetryChecks(runtimeFiles);
    runZeroKnowledgeChecks(runtimeFiles);
    runIcd11WhoRouteCheck();
    runLegacyOcrRetirementCheck();
    runLegacyPdfRetirementCheck();
    runAgentRouteChannelCheck();
    runHtmlSinkChecks();
    runBrowserLaunchChecks();
    reportAndExit();
}

export function validateIcd11WhoRouteSource(source) {
    const issues = new Set();
    const sourceFile = ts.createSourceFile(
        'app/api/icd/proxy/route.ts',
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );
    if (sourceFile.parseDiagnostics.length > 0) issues.add('route source has syntax errors');

    const imports = sourceFile.statements.filter(ts.isImportDeclaration);
    if (imports.length !== 4) issues.add('route must have exactly four static imports');
    if (!imports.some(isCanonicalIcdNextServerImport)) issues.add('NextRequest must remain a type-only canonical import');
    if (!imports.some((node) => isCanonicalNamedImport(
        node,
        '@/lib/reference-data/icd11-who-http-route',
        ['createIcd11WhoHttpRoute'],
    ))) issues.add('WHO HTTP route factory import must remain canonical and unaliased');
    if (!imports.some((node) => isCanonicalNamedImport(
        node,
        '@/lib/reference-data/icd11-who-production',
        ['getIcd11WhoProductionRuntime'],
    ))) issues.add('WHO production runtime import must remain canonical and unaliased');
    if (!imports.some((node) => isCanonicalNamedImport(
        node,
        '@/lib/security/server-auth',
        ['requireSession'],
    ))) issues.add('web session import must remain canonical and unaliased');

    let compositionSeen = false;
    let getSeen = false;
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) || isInertStringStatement(statement)) continue;
        if (isCanonicalIcdComposition(statement, sourceFile) && !compositionSeen) {
            compositionSeen = true;
            continue;
        }
        if (isCanonicalIcdGetHandler(statement, sourceFile) && !getSeen) {
            getSeen = true;
            continue;
        }
        issues.add('route may contain only canonical imports, composition and GET delegation');
    }
    if (!compositionSeen) issues.add('server-owned WHO composition is missing or changed');
    if (!getSeen) issues.add('thin GET delegation is missing or changed');
    return [...issues];
}

function isCanonicalIcdNextServerImport(node) {
    if (!ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== 'next/server') return false;
    if (node.attributes || node.assertClause) return false;
    const clause = node.importClause;
    if (!clause || !clause.isTypeOnly || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
    const elements = clause.namedBindings.elements;
    return elements.length === 1 && !elements[0].isTypeOnly && !elements[0].propertyName
        && elements[0].name.text === 'NextRequest';
}

function compactSource(node, sourceFile) {
    return node.getText(sourceFile).replace(/\s+/gu, '');
}

function isCanonicalIcdComposition(node, sourceFile) {
    if (!ts.isVariableStatement(node)) return false;
    return compactSource(node, sourceFile) === [
        'consthandleIcd11WhoRequest=createIcd11WhoHttpRoute(Object.freeze({',
        'authorize:async()=>(awaitrequireSession())!==null,',
        'getRuntime:getIcd11WhoProductionRuntime,',
        '}));',
    ].join('');
}

function isCanonicalIcdGetHandler(node, sourceFile) {
    if (!ts.isFunctionDeclaration(node)) return false;
    return compactSource(node, sourceFile) === [
        'exportasyncfunctionGET(request:NextRequest):Promise<Response>{',
        'returnhandleIcd11WhoRequest(request);',
        '}',
    ].join('');
}

export function validateAgentRouteSource(source, relativePath) {
    const issues = new Set();
    const sourceFile = ts.createSourceFile(relativePath, source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    if (sourceFile.parseDiagnostics.length > 0) issues.add('route source has syntax errors');
    const operationBindings = new Set();
    let guardImported = false;
    for (const statement of sourceFile.statements.filter(ts.isImportDeclaration)) {
        const specifier = ts.isStringLiteral(statement.moduleSpecifier) ? statement.moduleSpecifier.text : '';
        if (!AGENT_NEUTRAL_MODULES.has(specifier) && !AGENT_OPERATION_MODULES.has(specifier)) {
            issues.add(`${specifier} must be classified as an operation or neutral module of the agent channel`);
        }
        const clause = statement.importClause;
        if (!clause || clause.isTypeOnly) continue;
        const named = clause.namedBindings && ts.isNamedImports(clause.namedBindings) ? clause.namedBindings.elements : [];
        if (specifier === AGENT_CHANNEL_MODULE) {
            for (const element of named) {
                if ((element.propertyName ?? element.name).text === AGENT_CHANNEL_GUARD) {
                    if (element.propertyName) issues.add(`${AGENT_CHANNEL_GUARD} must be imported unaliased`);
                    else guardImported = true;
                }
            }
        }
        if (!AGENT_OPERATION_MODULES.has(specifier)) continue;
        if (clause.name || (clause.namedBindings && !ts.isNamedImports(clause.namedBindings))) {
            issues.add(`${specifier} must use named imports`);
        }
        for (const element of named) {
            if (!element.isTypeOnly && !AGENT_OPERATION_ERRORS.has((element.propertyName ?? element.name).text)) operationBindings.add(element.name.text);
        }
    }
    const isFactoryCall = (node) => ts.isCallExpression(node.parent) && node.parent.expression === node
        && ts.isVariableDeclaration(node.parent.parent) && node.parent.parent.initializer === node.parent
        && ts.isIdentifier(node.parent.parent.name);
    const visit = (node, guarded) => {
        if (ts.isImportDeclaration(node)) return;
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && node.expression.text === AGENT_CHANNEL_GUARD && guardImported) {
            const [, , operation, consume] = node.arguments;
            const operationFree = !operation || operation.kind === ts.SyntaxKind.NullKeyword;
            if (operationFree && !AGENT_OPERATION_FREE_READS.has(relativePath)) {
                issues.add(`${AGENT_CHANNEL_GUARD} without an operation is reserved for operation-free reads`);
            }
            node.arguments.forEach((argument) => visit(argument, argument === consume ? guarded || !operationFree : guarded));
            return;
        }
        if (ts.isIdentifier(node) && operationBindings.has(node.text) && !guarded
            && !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
            && !(ts.isVariableDeclaration(node.parent) && node.parent.name === node)) {
            if (isFactoryCall(node)) operationBindings.add(node.parent.parent.name.text);
            else issues.add(`${node.text} must run inside the consume callback of ${AGENT_CHANNEL_GUARD} with an operation`);
        }
        ts.forEachChild(node, (child) => visit(child, guarded));
    };
    visit(sourceFile, false);
    return [...issues];
}

function runAgentRouteChannelCheck() {
    const routes = collectRuntimeFiles([AGENT_ROUTE_ROOT]);
    for (const route of routes.filter((file) => path.basename(file) === 'route.ts')) {
        const relativePath = path.relative(ROOT_DIR, route).split(path.sep).join('/');
        for (const issue of validateAgentRouteSource(fs.readFileSync(route, 'utf8'), relativePath)) addFinding({
            code: 'NR-AGENT-CHANNEL', file: relativePath, line: 1, message: issue, snippet: 'agent operations pass through the mandate egress check',
        });
    }
}

export function validateLegacyOcrRetirementSource(source) {
    const issues = new Set();
    const sourceFile = ts.createSourceFile(
        'app/api/ocr/extract/route.ts',
        source,
        ts.ScriptTarget.Latest,
        true,
        ts.ScriptKind.TS,
    );
    if (sourceFile.parseDiagnostics.length > 0) issues.add('route source has syntax errors');

    const imports = sourceFile.statements.filter(ts.isImportDeclaration);
    if (imports.length !== 2) issues.add('route must have exactly two static imports');
    if (!imports.some(isCanonicalNextServerImport)) issues.add('Next server import must remain canonical and unaliased');
    if (!imports.some(isCanonicalAuthImport)) issues.add('authentication import must remain canonical and unaliased');

    const handlers = new Map();
    for (const [index, statement] of sourceFile.statements.entries()) {
        if (ts.isImportDeclaration(statement) || (index >= 2 && isInertStringStatement(statement))) continue;
        if (!ts.isFunctionDeclaration(statement) || !statement.name || !['GET', 'POST'].includes(statement.name.text)) {
            issues.add('route may contain only canonical imports, inert strings, GET and POST');
            continue;
        }
        if (handlers.has(statement.name.text)) issues.add(`${statement.name.text} must be declared exactly once`);
        handlers.set(statement.name.text, statement);
    }

    for (const name of ['GET', 'POST']) {
        const handler = handlers.get(name);
        if (!handler) issues.add(`${name} retirement handler is missing`);
        else validateRetirementHandler(handler, name, issues);
    }
    return [...issues];
}

export function validateLegacyPdfRetirementSource(source) {
    const issues = new Set();
    const sourceFile = ts.createSourceFile('app/api/pdf-extract/route.ts', source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
    if (sourceFile.parseDiagnostics.length > 0) issues.add('route source has syntax errors');
    const imports = sourceFile.statements.filter(ts.isImportDeclaration);
    if (imports.length !== 2) issues.add('route must have exactly two static imports');
    if (!imports.some((node) => isCanonicalNamedImport(node, 'next/server', ['NextResponse']))) issues.add('Next server import must remain canonical and unaliased');
    if (!imports.some((node) => isCanonicalNamedImport(node, '@/lib/security/server-auth', ['requireSession']))) issues.add('web authentication import must remain canonical and unaliased');

    let runtimeSeen = false;
    let post;
    for (const statement of sourceFile.statements) {
        if (ts.isImportDeclaration(statement) || isInertStringStatement(statement)) continue;
        if (isCanonicalPdfRuntimeStatement(statement) && !runtimeSeen) { runtimeSeen = true; continue; }
        if (ts.isFunctionDeclaration(statement) && statement.name?.text === 'POST' && !post) { post = statement; continue; }
        issues.add('route may contain only canonical imports, runtime, inert strings and POST');
    }
    if (!runtimeSeen) issues.add('nodejs runtime declaration is missing');
    if (!post) issues.add('POST retirement handler is missing');
    else validatePdfRetirementHandler(post, issues);
    return [...issues];
}

function isCanonicalPdfRuntimeStatement(node) {
    if (!ts.isVariableStatement(node) || !hasModifier(node, ts.SyntaxKind.ExportKeyword)) return false;
    if ((node.declarationList.flags & ts.NodeFlags.Const) === 0 || node.declarationList.declarations.length !== 1) return false;
    const declaration = node.declarationList.declarations[0];
    return ts.isIdentifier(declaration.name) && declaration.name.text === 'runtime'
        && !declaration.type && !declaration.exclamationToken
        && ts.isStringLiteral(declaration.initializer) && declaration.initializer.text === 'nodejs';
}

function validatePdfRetirementHandler(handler, issues) {
    if (ts.getDecorators(handler)?.length || handler.parameters.some((parameter) => ts.getDecorators(parameter)?.length)) issues.add('POST declaration and parameter decorators are forbidden');
    if (!hasModifier(handler, ts.SyntaxKind.ExportKeyword) || !hasModifier(handler, ts.SyntaxKind.AsyncKeyword)
        || hasModifier(handler, ts.SyntaxKind.DefaultKeyword) || handler.asteriskToken || handler.typeParameters?.length
        || handler.parameters.length !== 0 || !handler.body) { issues.add('POST must keep the exact exported async handler shape'); return; }
    const statements = handler.body.statements;
    if (statements.length !== 3) { issues.add('POST must contain only authentication, unauthorized denial and retirement denial'); return; }
    if (!isCanonicalWebAuthStatement(statements[0])) issues.add('POST must await canonical web authentication as its first statement');
    if (!isCanonicalUnauthorizedIf(statements[1])) issues.add('POST must keep the exact no-store 401 Unauthorized denial');
    if (!isCanonicalResponseReturn(statements[2], 410, [['error', 'PDF extraction endpoint retired'], ['code', 'PDF_EXTRACTION_RETIRED']])) issues.add('POST must keep the exact no-store 410 PDF_EXTRACTION_RETIRED denial');
}

function isCanonicalWebAuthStatement(node) {
    if (!ts.isVariableStatement(node) || (node.declarationList.flags & ts.NodeFlags.Const) === 0) return false;
    const declarations = node.declarationList.declarations;
    if (declarations.length !== 1 || !ts.isIdentifier(declarations[0].name) || declarations[0].name.text !== 'session') return false;
    const awaited = declarations[0].initializer;
    return Boolean(awaited && ts.isAwaitExpression(awaited) && ts.isCallExpression(awaited.expression)
        && ts.isIdentifier(awaited.expression.expression) && awaited.expression.expression.text === 'requireSession'
        && !awaited.expression.questionDotToken && !awaited.expression.typeArguments?.length && awaited.expression.arguments.length === 0);
}

function isCanonicalNamedImport(node, moduleName, expectedNames) {
    if (!ts.isStringLiteral(node.moduleSpecifier) || node.moduleSpecifier.text !== moduleName) return false;
    if (node.attributes || node.assertClause) return false;
    const clause = node.importClause;
    if (!clause || clause.isTypeOnly || clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) return false;
    const names = clause.namedBindings.elements;
    if (names.length !== expectedNames.length) return false;
    return expectedNames.every((expected) => names.some((element) => (
        !element.isTypeOnly && !element.propertyName && element.name.text === expected
    )));
}

function isCanonicalNextServerImport(node) {
    return isCanonicalNamedImport(node, 'next/server', ['NextRequest', 'NextResponse']);
}

function isCanonicalAuthImport(node) {
    return isCanonicalNamedImport(node, '@/lib/security/server-auth', ['requireSessionOrLocalToken']);
}

function isInertStringStatement(node) {
    return ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression);
}

function hasModifier(node, kind) {
    return Boolean(ts.canHaveModifiers(node) && ts.getModifiers(node)?.some((modifier) => modifier.kind === kind));
}

function validateRetirementHandler(handler, name, issues) {
    if (ts.getDecorators(handler)?.length || handler.parameters.some((parameter) => ts.getDecorators(parameter)?.length))
        issues.add(`${name} declaration and parameter decorators are forbidden`);
    if (!hasModifier(handler, ts.SyntaxKind.ExportKeyword) || !hasModifier(handler, ts.SyntaxKind.AsyncKeyword)) {
        issues.add(`${name} must remain an exported async function`);
    }
    if (hasModifier(handler, ts.SyntaxKind.DefaultKeyword) || handler.asteriskToken
        || handler.typeParameters?.length || handler.parameters.length !== 1 || !handler.body) {
        issues.add(`${name} must keep the exact request handler shape`);
        return;
    }
    const parameter = handler.parameters[0];
    const validParameter = ts.isIdentifier(parameter.name)
        && parameter.name.text === 'request'
        && !parameter.initializer
        && !parameter.dotDotDotToken
        && ts.isTypeReferenceNode(parameter.type)
        && ts.isIdentifier(parameter.type.typeName)
        && parameter.type.typeName.text === 'NextRequest';
    if (!validParameter) issues.add(`${name} request parameter must remain canonical`);

    const statements = handler.body.statements;
    if (statements.length !== 3) {
        issues.add(`${name} must contain only authentication, unauthorized denial and retirement denial`);
        return;
    }
    if (!isCanonicalAuthStatement(statements[0])) issues.add(`${name} must await canonical authentication as its first statement`);
    if (!isCanonicalUnauthorizedIf(statements[1])) issues.add(`${name} must keep the exact no-store 401 Unauthorized denial`);
    if (!isCanonicalResponseReturn(statements[2], 410, [
        ['error', 'OCR extraction endpoint retired'],
        ['code', 'OCR_EXTRACTION_RETIRED'],
    ])) issues.add(`${name} must keep the exact no-store 410 OCR_EXTRACTION_RETIRED denial`);
}

function isCanonicalAuthStatement(node) {
    if (!ts.isVariableStatement(node) || (node.declarationList.flags & ts.NodeFlags.Const) === 0) return false;
    const declarations = node.declarationList.declarations;
    if (declarations.length !== 1 || !ts.isIdentifier(declarations[0].name) || declarations[0].name.text !== 'session') return false;
    const awaited = declarations[0].initializer;
    if (!awaited || !ts.isAwaitExpression(awaited) || !ts.isCallExpression(awaited.expression)) return false;
    const call = awaited.expression;
    return ts.isIdentifier(call.expression)
        && call.expression.text === 'requireSessionOrLocalToken'
        && !call.questionDotToken
        && !call.typeArguments?.length
        && call.arguments.length === 1
        && ts.isIdentifier(call.arguments[0])
        && call.arguments[0].text === 'request';
}

function isCanonicalUnauthorizedIf(node) {
    if (!ts.isIfStatement(node) || node.elseStatement) return false;
    const condition = node.expression;
    if (!ts.isPrefixUnaryExpression(condition)
        || condition.operator !== ts.SyntaxKind.ExclamationToken
        || !ts.isIdentifier(condition.operand)
        || condition.operand.text !== 'session') return false;
    return ts.isBlock(node.thenStatement)
        && node.thenStatement.statements.length === 1
        && isCanonicalResponseReturn(node.thenStatement.statements[0], 401, [['error', 'Unauthorized']]);
}

function isCanonicalResponseReturn(node, status, bodyEntries) {
    if (!ts.isReturnStatement(node) || !node.expression || !ts.isCallExpression(node.expression)) return false;
    const call = node.expression;
    if (!ts.isPropertyAccessExpression(call.expression)
        || !ts.isIdentifier(call.expression.expression)
        || call.expression.expression.text !== 'NextResponse'
        || call.expression.name.text !== 'json'
        || call.arguments.length !== 2) return false;
    return isExactStringObject(call.arguments[0], bodyEntries)
        && isExactResponseOptions(call.arguments[1], status);
}

function isExactStringObject(node, entries) {
    if (!ts.isObjectLiteralExpression(node) || node.properties.length !== entries.length) return false;
    return entries.every(([name, value], index) => {
        const property = node.properties[index];
        return ts.isPropertyAssignment(property)
            && ((ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) && property.name.text === name)
            && ts.isStringLiteral(property.initializer)
            && property.initializer.text === value;
    });
}

function isExactResponseOptions(node, status) {
    if (!ts.isObjectLiteralExpression(node) || node.properties.length !== 2) return false;
    const [statusProperty, headersProperty] = node.properties;
    return ts.isPropertyAssignment(statusProperty)
        && ts.isIdentifier(statusProperty.name)
        && statusProperty.name.text === 'status'
        && ts.isNumericLiteral(statusProperty.initializer)
        && Number(statusProperty.initializer.text) === status
        && ts.isPropertyAssignment(headersProperty)
        && ts.isIdentifier(headersProperty.name)
        && headersProperty.name.text === 'headers'
        && isExactStringObject(headersProperty.initializer, [['cache-control', 'no-store']]);
}

function runLegacyOcrRetirementCheck() {
    const relativePath = 'app/api/ocr/extract/route.ts';
    const source = fs.readFileSync(path.join(ROOT_DIR, relativePath), 'utf8');
    for (const issue of validateLegacyOcrRetirementSource(source)) {
        addFinding({
            code: 'NR-OCR-RETIRED',
            file: relativePath,
            line: 1,
            message: issue,
            snippet: 'legacy OCR route retirement boundary',
        });
    }
}

function runIcd11WhoRouteCheck() {
    const relativePath = 'app/api/icd/proxy/route.ts';
    const source = fs.readFileSync(path.join(ROOT_DIR, relativePath), 'utf8');
    for (const issue of validateIcd11WhoRouteSource(source)) addFinding({
        code: 'NR-ICD-WHO-ROUTE',
        file: relativePath,
        line: 1,
        message: issue,
        snippet: 'authenticated server-owned WHO route boundary',
    });
}

function runLegacyPdfRetirementCheck() {
    const relativePath = 'app/api/pdf-extract/route.ts';
    const source = fs.readFileSync(path.join(ROOT_DIR, relativePath), 'utf8');
    for (const issue of validateLegacyPdfRetirementSource(source)) addFinding({
        code: 'NR-PDF-RETIRED', file: relativePath, line: 1, message: issue, snippet: 'legacy PDF route retirement boundary',
    });
}

function collectRuntimeFiles(roots = RUNTIME_ROOTS, extensions = RUNTIME_EXTENSIONS) {
    const files = [];
    for (const root of roots) {
        walkRuntimeTree(path.join(ROOT_DIR, root), files, extensions);
    }
    return files;
}

function runHtmlSinkChecks() {
    for (const file of collectRuntimeFiles(HTML_SINK_ROOTS, HTML_SINK_EXTENSIONS)) {
        const relativePath = toRelative(file);
        if (/(?:^|\/)(?:fixtures|test-fixtures)\/|\.(?:test|spec|test-support)\./u.test(relativePath)) continue;
        const source = fs.readFileSync(file, 'utf8');
        for (const { line, message } of validateHtmlSinkSource(source, relativePath)) {
            addFinding({ code: 'NR-HTML', file: relativePath, line, message, snippet: '' });
        }
    }
}

function runBrowserLaunchChecks() {
    for (const { file, line, message } of repositoryBrowserLaunchFindings(ROOT_DIR)) {
        addFinding({ code: 'NR-BROWSER', file, line, message, snippet: '' });
    }
}

function walkRuntimeTree(currentPath, files, extensions) {
    if (!fs.existsSync(currentPath)) return;
    const stat = fs.statSync(currentPath);
    if (!stat.isDirectory()) return;

    for (const entry of fs.readdirSync(currentPath, { withFileTypes: true })) {
        if (SKIPPED_DIRS.has(entry.name)) continue;
        const fullPath = path.join(currentPath, entry.name);
        if (entry.isDirectory()) {
            walkRuntimeTree(fullPath, files, extensions);
            continue;
        }
        if (!entry.isFile()) continue;
        if (!extensions.has(path.extname(entry.name))) continue;
        files.push(fullPath);
    }
}

function runCredentialLiteralChecks(runtimeFiles) {
    const rules = [
        {
            code: 'NR-CRED',
            message: 'Hardcoded username literal in runtime auth path',
            regex: /\busername\s*[:=]\s*["'`][^"'`\r\n]+["'`]/g,
            allowlistKind: 'credentialLiterals',
        },
        {
            code: 'NR-CRED',
            message: 'Hardcoded password literal in runtime auth path',
            regex: /\bpassword\s*[:=]\s*["'`][^"'`\r\n]+["'`]/g,
            allowlistKind: 'credentialLiterals',
        },
        {
            code: 'NR-CRED',
            message: 'Hardcoded PIN literal in runtime auth path',
            regex: /\bpin\s*[:=]\s*["'`][^"'`\r\n]+["'`]/g,
            allowlistKind: 'credentialLiterals',
        },
    ];

    for (const filePath of runtimeFiles) {
        const relativePath = toRelative(filePath);
        const lines = readLines(filePath);
        lines.forEach((line, index) => {
            for (const rule of rules) {
                rule.regex.lastIndex = 0;
                const matches = Array.from(line.matchAll(rule.regex));
                for (const match of matches) {
                    if (match[0].includes('local-api')) continue;
                    if (isAllowlisted(rule.allowlistKind, relativePath, line)) continue;
                    addFinding({
                        code: rule.code,
                        file: relativePath,
                        line: index + 1,
                        message: rule.message,
                        snippet: match[0],
                    });
                }
            }
        });
    }
}

function runExternalUrlChecks(runtimeFiles) {
    const urlRegex = /https?:\/\/[^\s"'`)>]+/g;

    for (const filePath of runtimeFiles) {
        const relativePath = toRelative(filePath);
        if (relativePath.startsWith('lib/fhir/')) continue;
        const lines = readLines(filePath);
        lines.forEach((line, index) => {
            if (line.includes('system:')) return;
            if (line.includes('href=')) return;

            const matches = Array.from(line.matchAll(urlRegex));
            for (const match of matches) {
                const rawUrl = match[0];
                if (isExternalUrlLiteralAllowed(relativePath, rawUrl, line)) continue;

                addFinding({
                    code: 'NR-EGRESS',
                    file: relativePath,
                    line: index + 1,
                    message: 'Non-local runtime URL literal requires explicit allowlist or redesign',
                    snippet: rawUrl,
                });
            }
        });
    }
}

export function isExternalUrlLiteralAllowed(relativePath, rawUrl, sourceLine = rawUrl) {
    let parsed;
    try {
        parsed = new URL(rawUrl);
    } catch {
        return true;
    }
    return LOCAL_HOSTS.has(parsed.hostname) || isAllowlisted('externalUrls', relativePath, sourceLine);
}

function runTelemetryChecks(runtimeFiles) {
    const packageJsonPath = path.join(ROOT_DIR, 'package.json');
    const packageJson = JSON.parse(fs.readFileSync(packageJsonPath, 'utf8'));
    const dependencies = {
        ...(packageJson.dependencies || {}),
        ...(packageJson.devDependencies || {}),
    };

    for (const packageName of TELEMETRY_PACKAGES) {
        if (dependencies[packageName]) {
            addFinding({
                code: 'NR-TELEMETRY',
                file: 'package.json',
                line: 1,
                message: 'Telemetry/analytics dependency present in repository',
                snippet: packageName,
            });
        }
    }

    const importRegex = new RegExp(
        String.raw`(?:from\s+['"]|require\(\s*['"]|import\(\s*['"])(${TELEMETRY_PACKAGES.map(escapeRegex).join('|')})['"]`,
        'g',
    );

    for (const filePath of runtimeFiles) {
        const relativePath = toRelative(filePath);
        const lines = readLines(filePath);
        lines.forEach((line, index) => {
            importRegex.lastIndex = 0;
            const matches = Array.from(line.matchAll(importRegex));
            for (const match of matches) {
                addFinding({
                    code: 'NR-TELEMETRY',
                    file: relativePath,
                    line: index + 1,
                    message: 'Telemetry/analytics import detected in runtime code',
                    snippet: match[1],
                });
            }
        });
    }
}

function runZeroKnowledgeChecks(runtimeFiles) {
    const requiredChecks = [
        {
            file: 'lib/schema.ts',
            token: "encryptedMasterKey: text('encrypted_master_key').notNull()",
            message: 'Users schema must keep encrypted master key as required field',
        },
        {
            file: 'lib/schema.ts',
            token: "salt: text('salt').notNull()",
            message: 'Users schema must keep salt as required field',
        },
        {
            file: 'app/api/auth/setup/route.ts',
            token: 'const { username, password, encryptedMasterKey, salt',
            message: 'Setup flow must accept encrypted master key and salt',
        },
        {
            file: 'app/api/auth/setup/route.ts',
            token: 'parseApiBody(authSetupSchema',
            message: 'Setup flow must validate the body through authSetupSchema (which requires encrypted master key and salt)',
        },
        {
            file: 'lib/api-schemas/auth.ts',
            token: 'encryptedMasterKey: requiredTextSchema',
            message: 'authSetupSchema must reject a missing/empty encrypted master key',
        },
        {
            file: 'lib/api-schemas/auth.ts',
            token: 'salt: requiredTextSchema',
            message: 'authSetupSchema must reject a missing/empty salt',
        },
        {
            file: 'app/api/auth/login/route.ts',
            token: 'encryptedMasterKey: user.encryptedMasterKey',
            message: 'Login flow must return encrypted master key for local unlock',
        },
        {
            file: 'app/api/auth/login/route.ts',
            token: 'salt: user.salt',
            message: 'Login flow must return salt for local unlock',
        },
        {
            file: 'lib/security/security.ts',
            token: "'PBKDF2'",
            message: 'Zero-knowledge flow must keep PBKDF2 key derivation',
        },
        {
            file: 'lib/security/security.ts',
            token: "'AES-GCM'",
            message: 'Zero-knowledge flow must keep AES-GCM wrapping/encryption',
        },
    ];

    for (const check of requiredChecks) {
        const filePath = path.join(ROOT_DIR, check.file);
        const contents = fs.readFileSync(filePath, 'utf8');
        if (!contents.includes(check.token)) {
            addFinding({
                code: 'NR-ZK',
                file: check.file,
                line: 1,
                message: check.message,
                snippet: check.token,
            });
        }
    }

    const persistedPinRegex = /\b(?:localStorage|sessionStorage)\.setItem\([^,\n]+,\s*[^)\n]*\b(pin|password)\b/i;
    for (const filePath of runtimeFiles) {
        if (!filePath.includes(`${path.sep}app${path.sep}`) && !filePath.includes(`${path.sep}lib${path.sep}`)) continue;
        const relativePath = toRelative(filePath);
        const lines = readLines(filePath);
        lines.forEach((line, index) => {
            if (!persistedPinRegex.test(line)) return;
            addFinding({
                code: 'NR-ZK',
                file: relativePath,
                line: index + 1,
                message: 'PIN/password must not be persisted in browser storage',
                snippet: line.trim(),
            });
        });
    }

    const localValidationChecks = [
        {
            file: 'app/api/proxy/ollama/chat/route.ts',
            token: 'attestLocalOllamaModel(baseUrl, body?.model, req.signal, body?.options?.num_ctx)',
            message: 'Ollama chat proxy must attest the selected local model before forwarding',
        },
        {
            file: 'app/api/proxy/ollama/chat/route.ts',
            token: 'assertLocalOllamaResponse(data, attestation)',
            message: 'Ollama chat proxy must reject responses that violate its local attestation',
        },
        {
            file: 'app/api/proxy/ollama/generate/route.ts',
            token: 'attestLocalOllamaModel(baseUrl, body?.model, req.signal, body?.options?.num_ctx)',
            message: 'Ollama generate proxy must attest the selected local model before forwarding',
        },
        {
            file: 'app/api/proxy/ollama/generate/route.ts',
            token: 'assertLocalOllamaResponse(data, attestation)',
            message: 'Ollama generate proxy must reject responses that violate its local attestation',
        },
        {
            file: 'app/api/ai/models/route.ts',
            token: '.filter(isLocalOllamaModelDescriptor)',
            message: 'Ollama model discovery must exclude remote model descriptors',
        },
        {
            file: 'app/api/ai/pull/route.ts',
            token: "new OllamaLocalityError('model_pull_disabled')",
            message: 'Ollama model pull must remain disabled in the local-only clinical lane',
        },
    ];

    for (const check of localValidationChecks) {
        const filePath = path.join(ROOT_DIR, check.file);
        const contents = fs.readFileSync(filePath, 'utf8');
        if (!contents.includes(check.token)) {
            addFinding({
                code: 'NR-EGRESS',
                file: check.file,
                line: 1,
                message: check.message,
                snippet: check.token,
            });
        }
    }
}

function isAllowlisted(kind, relativePath, line) {
    const entries = NEVER_REGRESS_ALLOWLIST[kind] || [];
    return entries.some((entry) => {
        if (entry.path !== relativePath) return false;
        return new RegExp(entry.pattern).test(line);
    });
}

function readLines(filePath) {
    return fs.readFileSync(filePath, 'utf8').split(/\r?\n/);
}

function toRelative(filePath) {
    return path.relative(ROOT_DIR, filePath).split(path.sep).join('/');
}

function addFinding(finding) {
    findings.push(finding);
}

function reportAndExit() {
    if (findings.length === 0) {
        console.log('check:never-regress passed');
        console.log(`Scanned ${RUNTIME_ROOTS.join(', ')} for default creds, egress drift, telemetry, and zero-knowledge invariants.`);
        console.log(`Checked HTML assignments in ${HTML_SINK_ROOTS.join(', ')}.`);
        console.log('Checked test browser launches in tracked and untracked sources.');
        process.exit(0);
    }

    console.error(`check:never-regress failed with ${findings.length} finding(s):`);
    for (const finding of findings) {
        console.error(`- [${finding.code}] ${finding.file}:${finding.line} ${finding.message}`);
        console.error(`  ${finding.snippet}`);
    }
    process.exit(1);
}

function escapeRegex(value) {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
