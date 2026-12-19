import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import ts from 'typescript';

const SECURE_FILE = 'e2e/fixtures/secure-browser.ts';
const SECURE_MODULE = SECURE_FILE.replace(/\.ts$/u, '');
const WRAPPERS = new Set(['secureLaunch', 'isolatedChromeLaunch']);
const BROWSER_MODULES = new Set(['playwright', 'playwright-core', 'playwright-chromium', '@playwright/test', 'puppeteer', 'puppeteer-core']);
const LAUNCHES = new Set(['launch', 'launchPersistentContext', 'launchServer']);
const CONNECTS = new Set(['connect', 'connectOverCDP']);
const BROWSER_TYPES = /^(?:chromium|firefox|webkit|browserType)$/u;
const DENIED_OPTIONS = new Set(['ignoreDefaultArgs', 'proxy']);
const DENIED_OVERRIDES = new Set([...DENIED_OPTIONS, 'args', 'executablePath']);
const DANGEROUS_FLAG = /(?<![\w-])--(?:no-sandbox|disable-setuid-sandbox|disable-gpu-sandbox|no-zygote|proxy-server|no-proxy-server|proxy-bypass-list|proxy-pac-url|proxy-auto-detect|host-resolver-rules)\b/u;
const SOURCE_EXTENSION = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const ADVICE = `Usa secureLaunch({ ... }) o isolatedChromeLaunch(origin) da ${SECURE_FILE}.`;

function propertyName(node) {
    if (!node) return undefined;
    if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
    if (ts.isComputedPropertyName(node) && ts.isStringLiteralLike(node.expression)) return node.expression.text;
    return undefined;
}

function unwrap(node) {
    let current = node;
    while (current && (ts.isParenthesizedExpression(current) || ts.isAsExpression(current)
        || ts.isSatisfiesExpression(current) || ts.isNonNullExpression(current))) current = current.expression;
    return current;
}

function resolvesToSecureModule(specifier, fileName) {
    if (!specifier.startsWith('.')) return false;
    const target = path.posix.normalize(path.posix.join(path.posix.dirname(fileName), specifier));
    return target.replace(/\.ts$/u, '') === SECURE_MODULE;
}

function moduleOf(node) {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) return node.moduleSpecifier.text;
    if (ts.isCallExpression(node) && node.arguments.length === 1 && ts.isStringLiteralLike(node.arguments[0])
        && (node.expression.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(node.expression) && node.expression.text === 'require'))) {
        return node.arguments[0].text;
    }
    return undefined;
}

function hasOnlyAllowedProperties(literal, denied, firstAllowed = 0) {
    return literal.properties.every((property, index) => index < firstAllowed
        || ((ts.isPropertyAssignment(property) || ts.isShorthandPropertyAssignment(property)) && !denied.has(propertyName(property.name))));
}

function bindingsOf(node) {
    if (ts.isImportDeclaration(node)) {
        const bindings = node.importClause?.namedBindings;
        const elements = bindings && ts.isNamedImports(bindings) ? bindings.elements : [];
        return { specifier: moduleOf(node), names: elements.map(element => [(element.propertyName ?? element.name).text, element.name.text]) };
    }
    if (!ts.isVariableDeclaration(node) || !ts.isObjectBindingPattern(node.name) || !node.initializer) return undefined;
    let initializer = unwrap(node.initializer);
    if (ts.isAwaitExpression(initializer)) initializer = unwrap(initializer.expression);
    const specifier = moduleOf(initializer);
    if (!specifier) return undefined;
    const names = node.name.elements.flatMap(element => ts.isIdentifier(element.name) && !element.dotDotDotToken
        ? [[propertyName(element.propertyName) ?? element.name.text, element.name.text]] : []);
    return { specifier, names };
}

export function validateBrowserLaunchSource(source, fileName) {
    if (fileName === SECURE_FILE) return [];
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const wrappers = new Map();
    const secureUses = new Set();
    const configFactories = new Set();
    let usesBrowser = false;
    let configCall;
    let spreadsSecureUse = false;
    function collect(node) {
        if (ts.isStringLiteralLike(node) && BROWSER_MODULES.has(node.text)) usesBrowser = true;
        const binding = bindingsOf(node);
        for (const [imported, local] of binding?.names ?? []) {
            if (binding.specifier === '@playwright/test' && imported === 'defineConfig') configFactories.add(local);
            if (!resolvesToSecureModule(binding.specifier, fileName)) continue;
            if (WRAPPERS.has(imported)) wrappers.set(local, imported);
            if (imported === 'secureBrowserUse') secureUses.add(local);
        }
        ts.forEachChild(node, collect);
    }
    collect(file);

    function wrapperCall(node) {
        const call = unwrap(node);
        if (!call || !ts.isCallExpression(call) || call.questionDotToken || !ts.isIdentifier(call.expression)) return false;
        const wrapper = wrappers.get(call.expression.text);
        if (wrapper === 'isolatedChromeLaunch') return call.arguments.length === 1;
        if (wrapper !== 'secureLaunch' || call.arguments.length !== 1) return false;
        const options = unwrap(call.arguments[0]);
        return ts.isObjectLiteralExpression(options) && hasOnlyAllowedProperties(options, DENIED_OPTIONS);
    }
    function secureOptions(node) {
        if (wrapperCall(node)) return true;
        const options = unwrap(node);
        if (!options || !ts.isObjectLiteralExpression(options) || !options.properties.length) return false;
        const [first] = options.properties;
        return ts.isSpreadAssignment(first) && wrapperCall(first.expression) && hasOnlyAllowedProperties(options, DENIED_OVERRIDES, 1);
    }
    const issues = [];
    const report = (node, message) => issues.push({ position: node.getStart(file), message });
    function visit(node) {
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
            const method = node.expression.name.text;
            const receiver = unwrap(node.expression.expression);
            const receiverName = ts.isIdentifier(receiver) ? receiver.text : ts.isPropertyAccessExpression(receiver) ? receiver.name.text : '';
            const browserType = usesBrowser || BROWSER_TYPES.test(receiverName);
            if (browserType && LAUNCHES.has(method) && !secureOptions(node.arguments[method === 'launchPersistentContext' ? 1 : 0])) {
                report(node, `${method} avvia un browser senza sandbox o senza rete limitata al loopback. ${ADVICE}`);
            }
            if (CONNECTS.has(method) && BROWSER_TYPES.test(receiverName)) {
                report(node, `${method} collega i test a un browser avviato fuori dalla fixture sicura. ${ADVICE}`);
            }
        }
        if (ts.isCallExpression(node) && ts.isIdentifier(node.expression) && configFactories.has(node.expression.text)) configCall ??= node;
        if (ts.isSpreadAssignment(node) && ts.isIdentifier(node.expression) && secureUses.has(node.expression.text)) spreadsSecureUse = true;
        if (usesBrowser && (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node)) && propertyName(node.name) === 'launchOptions'
            && !(ts.isPropertyAssignment(node) && wrapperCall(node.initializer))) {
            report(node, `launchOptions scavalca le opzioni sicure della configurazione. ${ADVICE}`);
        }
        if (usesBrowser && (ts.isShorthandPropertyAssignment(node) || (ts.isPropertyAssignment(node) && unwrap(node.initializer).kind !== ts.SyntaxKind.TrueKeyword))
            && propertyName(node.name) === 'chromiumSandbox') {
            report(node, `chromiumSandbox deve restare true. ${ADVICE}`);
        }
        if (usesBrowser && (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node))
            && DANGEROUS_FLAG.test(node.text)) {
            report(node, `Il flag ${node.text.match(DANGEROUS_FLAG)[0]} toglie la sandbox, la sicurezza della pagina o il confine di rete. ${ADVICE}`);
        }
        ts.forEachChild(node, visit);
    }
    visit(file);
    if (configCall && !spreadsSecureUse) report(configCall, `La configurazione Playwright deve includere ...secureBrowserUse da ${SECURE_FILE}.`);
    return issues.sort((left, right) => left.position - right.position)
        .map(({ position, message }) => ({ line: file.getLineAndCharacterOfPosition(position).line + 1, message }));
}

export function repositoryBrowserLaunchFindings(root) {
    const listed = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], { cwd: root, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });
    const findings = [];
    for (const relativePath of new Set(listed.split('\0'))) {
        if (!SOURCE_EXTENSION.test(relativePath) || relativePath.split('/').includes('node_modules')) continue;
        const absolute = path.join(root, relativePath);
        if (!existsSync(absolute)) continue;
        const source = readFileSync(absolute, 'utf8');
        if (!/playwright|puppeteer/u.test(source)) continue;
        for (const issue of validateBrowserLaunchSource(source, relativePath)) findings.push({ file: relativePath, ...issue });
    }
    return findings;
}
