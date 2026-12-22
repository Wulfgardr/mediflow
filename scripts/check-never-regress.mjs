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

const retiredPaths = [
    'api/ocr/extract', 'api/pdf-extract', 'api/attachments/sample/ocr-replay',
    'api/proxy/ollama/generate', 'api/ai/pull', 'api/system/redaction',
];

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
    for (const file of retiredRouteFiles(fs.globSync('app/**/route.*', { cwd: ROOT_DIR }))) {
        addFinding({
            code: 'NR-RETIRED-ROUTE', file, line: 1,
            message: 'Retired HTTP endpoints must remain absent', snippet: file,
        });
    }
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

export function retiredRouteFiles(files) {
    return files.filter(file => {
        const segments = file.split(/[\\/]/u).slice(1, -1).filter(part => !part.startsWith('('));
        const pattern = segments.map(part => {
            if (part.startsWith('[[...')) return '(?:/.*)?';
            if (part.startsWith('[...')) return '/.+';
            return part.startsWith('[') ? '/[^/]+' : '/' + escapeRegex(part);
        }).join('');
        const matcher = new RegExp('^' + pattern + '$', 'u');
        return retiredPaths.some(route => matcher.test('/' + route));
    });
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

function isInertStringStatement(node) {
    return ts.isExpressionStatement(node) && ts.isStringLiteral(node.expression);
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
            file: 'app/api/ai/models/route.ts',
            token: '.filter(isLocalOllamaModelDescriptor)',
            message: 'Ollama model discovery must exclude remote model descriptors',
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
