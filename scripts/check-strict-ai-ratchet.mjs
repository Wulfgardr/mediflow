#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import ts from 'typescript';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const BASELINE_FILE = 'scripts/strict-ai-ratchet.json';
const SOURCE_PATHSPECS = ['*.ts', '*.tsx', '*.mts', '*.cts', '*.js', '*.jsx', '*.mjs', '*.cjs'];
const TYPED_SOURCE = /\.(?:[cm]?ts|tsx)$/u;
const PARSING_BOUNDARIES = [/^lib\/api-schemas\//u, /-contract\.ts$/u, /-schemas?\.ts$/u, /-parser\.ts$/u];
const DISABLE_DIRECTIVE = /^(?:\/\/|\/\*)\s*eslint-disable(?:-next-line|-line)?(?=\s|\*\/|$)/u;
const DIRECTIVE_REASON = /\s-{2,}\s+\S/u;
const UPDATE_COMMAND = `node scripts/check-strict-ai-ratchet.mjs --update`;

export const SYNTAX_RULES = Object.freeze({
    'no-explicit-any': 'Sostituisci `any` con il tipo vero, oppure con `unknown` seguito da un controllo che lo restringe.',
    'type-assertion': 'Togli il cast `as`: restringi il tipo con un controllo (typeof, in, Array.isArray, schema). '
        + 'I cast sono ammessi solo nei moduli di parsing: lib/api-schemas/**, *-contract.ts, *-schema.ts, *-schemas.ts, *-parser.ts.',
    'empty-catch': 'Un `catch` vuoto nasconde il guasto: gestisci l\'errore, propagalo o trasformalo in un esito tipizzato.',
    'catch-discards-error': 'Il `catch` scarta l\'errore: usalo (esito tipizzato, `cause`, log tecnico) o lascia che si propaghi.',
    'eslint-disable-without-reason': 'Scrivi il motivo dopo `--` (`// eslint-disable-next-line regola -- motivo`) o correggi il codice e togli la direttiva.',
});

export const TYPE_RULES = Object.freeze({
    'exact-optional-property-types': 'Con exactOptionalPropertyTypes un campo opzionale non accetta `undefined` esplicito: '
        + 'ometti la chiave (spread condizionale) o dichiara `campo?: T | undefined` solo se `undefined` ha un significato.',
    'no-unchecked-indexed-access': 'Con noUncheckedIndexedAccess `a[i]` e `record[k]` possono mancare: controlla il valore prima di usarlo.',
    'no-misused-promises': 'Una promessa finisce dove si attende un valore sincrono (handler, condizione, spread): '
        + 'avvolgila in una funzione che gestisce l\'esito o usa `void` con un `.catch`.',
    'await-thenable': 'Togli `await` da un valore che non è una promessa, oppure correggi il tipo della funzione chiamata.',
    'switch-default-over-union': 'Lo switch su un\'unione si affida a `default`: elenca i casi dell\'unione così un membro nuovo non finisce nel ramo generico.',
});

const STRICT_FLAGS = Object.freeze({
    'exact-optional-property-types': 'exactOptionalPropertyTypes',
    'no-unchecked-indexed-access': 'noUncheckedIndexedAccess',
});

const TYPED_LINT_RULES = Object.freeze({
    'no-misused-promises': ['@typescript-eslint/no-misused-promises', 'error'],
    'await-thenable': ['@typescript-eslint/await-thenable', 'error'],
    'switch-default-over-union': ['@typescript-eslint/switch-exhaustiveness-check',
        ['error', { considerDefaultExhaustiveForUnions: false, requireDefaultForNonUnion: false }]],
});

export const PARTS = Object.freeze({ syntax: SYNTAX_RULES, types: TYPE_RULES });
const ALL_RULES = Object.freeze({ ...SYNTAX_RULES, ...TYPE_RULES });

function scriptKind(fileName) {
    if (fileName.endsWith('.tsx')) return ts.ScriptKind.TSX;
    if (TYPED_SOURCE.test(fileName)) return ts.ScriptKind.TS;
    if (fileName.endsWith('.jsx')) return ts.ScriptKind.JSX;
    return ts.ScriptKind.JS;
}

function identifierUsed(name, block) {
    let used = false;
    const visit = node => {
        if (used) return;
        if (ts.isIdentifier(node) && node.text === name) {
            const parent = node.parent;
            const isPropertyName = (ts.isPropertyAccessExpression(parent) && parent.name === node)
                || (ts.isPropertyAssignment(parent) && parent.name === node);
            if (!isPropertyName) used = true;
        }
        ts.forEachChild(node, visit);
    };
    visit(block);
    return used;
}

function catchRule(clause) {
    if (clause.block.statements.length === 0) return 'empty-catch';
    const binding = clause.variableDeclaration?.name;
    if (!binding) return 'catch-discards-error';
    if (ts.isIdentifier(binding) && !identifierUsed(binding.text, clause.block)) return 'catch-discards-error';
    return null;
}

function isTypeAssertion(node) {
    if (!ts.isAsExpression(node) && !ts.isTypeAssertionExpression(node)) return false;
    return !ts.isConstTypeReference(node.type);
}

export function countSyntaxViolations(source, fileName) {
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true, scriptKind(fileName));
    const typed = TYPED_SOURCE.test(fileName);
    const boundary = PARSING_BOUNDARIES.some(pattern => pattern.test(fileName));
    const counts = {};
    const add = rule => { counts[rule] = (counts[rule] ?? 0) + 1; };
    const seenComments = new Set();
    const inspectComments = ranges => {
        for (const range of ranges ?? []) {
            if (seenComments.has(range.pos)) continue;
            seenComments.add(range.pos);
            const text = source.slice(range.pos, range.end);
            if (DISABLE_DIRECTIVE.test(text) && !DIRECTIVE_REASON.test(text)) add('eslint-disable-without-reason');
        }
    };
    const visit = node => {
        if (ts.isJsxText(node) || ts.isJSDoc(node)) return;
        inspectComments(ts.getLeadingCommentRanges(source, node.pos));
        if (typed && node.kind === ts.SyntaxKind.AnyKeyword) add('no-explicit-any');
        if (typed && !boundary && isTypeAssertion(node)) add('type-assertion');
        if (ts.isCatchClause(node)) {
            const rule = catchRule(node);
            if (rule) add(rule);
        }
        for (const child of node.getChildren(file)) visit(child);
    };
    visit(file);
    return counts;
}

export function listSourceFiles(root = ROOT_DIR) {
    const output = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--', ...SOURCE_PATHSPECS], {
        cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024,
    });
    const files = new Set(output.split('\0').filter(file => file && fs.existsSync(path.join(root, file))));
    return [...files].sort();
}

export function countSyntaxRepository(root = ROOT_DIR, files = listSourceFiles(root)) {
    const counts = {};
    for (const file of files) {
        const found = countSyntaxViolations(fs.readFileSync(path.join(root, file), 'utf8'), file);
        if (Object.keys(found).length > 0) counts[file] = found;
    }
    return counts;
}

function addCount(counts, file, rule) {
    counts[file] ??= {};
    counts[file][rule] = (counts[file][rule] ?? 0) + 1;
}

function sharedSourceHost(options) {
    const host = ts.createCompilerHost(options, true);
    const cache = new Map();
    const read = host.getSourceFile.bind(host);
    host.getSourceFile = (fileName, languageVersion, onError, shouldCreate) => {
        const key = `${fileName}\0${JSON.stringify(languageVersion)}`;
        if (!cache.has(key)) cache.set(key, read(fileName, languageVersion, onError, shouldCreate));
        return cache.get(key);
    };
    return host;
}

function relativeRepositoryFile(root, fileName) {
    const relative = path.relative(root, fileName).split(path.sep).join('/');
    return relative.startsWith('..') || relative.startsWith('node_modules/') ? null : relative;
}

export function typeProgramFactory(root = ROOT_DIR, tsconfig = 'tsconfig.typecheck.json') {
    const parsed = ts.getParsedCommandLineOfConfigFile(path.join(root, tsconfig), { noEmit: true, incremental: false }, {
        ...ts.sys,
        onUnRecoverableConfigFileDiagnostic: diagnostic => {
            throw new Error(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
        },
    });
    if (!parsed) throw new Error(`Configurazione TypeScript non leggibile: ${tsconfig}`);
    const host = sharedSourceHost(parsed.options);
    return options => ts.createProgram({ rootNames: parsed.fileNames, options: { ...parsed.options, ...options }, host });
}

export function countStrictTypeDiagnostics(program, rule, root = ROOT_DIR) {
    const counts = {};
    const unattributed = [];
    for (const diagnostic of [...program.getSyntacticDiagnostics(), ...program.getSemanticDiagnostics()]) {
        const file = diagnostic.file ? relativeRepositoryFile(root, diagnostic.file.fileName) : null;
        if (!file) {
            unattributed.push(ts.flattenDiagnosticMessageText(diagnostic.messageText, '\n'));
            continue;
        }
        addCount(counts, file, rule);
    }
    if (unattributed.length > 0) throw new Error(`Diagnostica TypeScript senza file del repository:\n${unattributed.join('\n')}`);
    return counts;
}

export async function countTypedLint(program, root = ROOT_DIR) {
    const [{ ESLint }, { default: tseslint }] = await Promise.all([import('eslint'), import('typescript-eslint')]);
    const ruleByEslintId = new Map(Object.entries(TYPED_LINT_RULES).map(([rule, [eslintId]]) => [eslintId, rule]));
    const files = program.getRootFileNames()
        .map(fileName => relativeRepositoryFile(root, fileName))
        .filter(file => file && TYPED_SOURCE.test(file) && !file.endsWith('.d.ts'));
    const eslint = new ESLint({
        cwd: root,
        overrideConfigFile: true,
        ignore: false,
        errorOnUnmatchedPattern: false,
        overrideConfig: [{
            files: ['**/*.ts', '**/*.tsx', '**/*.mts', '**/*.cts'],
            languageOptions: { parser: tseslint.parser, parserOptions: { programs: [program], ecmaFeatures: { jsx: true } } },
            plugins: { '@typescript-eslint': tseslint.plugin },
            linterOptions: { reportUnusedDisableDirectives: 'off' },
            rules: Object.fromEntries(Object.values(TYPED_LINT_RULES)),
        }],
    });
    const counts = {};
    const fatal = [];
    for (const result of await eslint.lintFiles(files)) {
        const file = relativeRepositoryFile(root, result.filePath);
        for (const message of result.messages) {
            if (message.fatal) fatal.push(`${file}:${message.line} ${message.message}`);
            const rule = ruleByEslintId.get(message.ruleId);
            if (rule && file) addCount(counts, file, rule);
        }
    }
    if (fatal.length > 0) throw new Error(`ESLint non riesce a leggere alcuni file:\n${fatal.join('\n')}`);
    return counts;
}

function mergeCounts(...sources) {
    const merged = {};
    for (const source of sources) {
        for (const [file, rules] of Object.entries(source)) merged[file] = { ...merged[file], ...rules };
    }
    return merged;
}

async function lintCleanBaseProgram(program, root) {
    const base = program({});
    const baseErrors = [...base.getSyntacticDiagnostics(), ...base.getSemanticDiagnostics()];
    if (baseErrors.length > 0) {
        const [first] = baseErrors;
        const where = first.file ? `${relativeRepositoryFile(root, first.file.fileName)}: ` : '';
        throw new Error(`Il typecheck ordinario ha ${baseErrors.length} errori (${where}${ts.flattenDiagnosticMessageText(first.messageText, ' ')}): `
            + 'correggi prima `npm run typecheck`.');
    }
    return countTypedLint(base, root);
}

export async function countTypesRepository(root = ROOT_DIR) {
    const program = typeProgramFactory(root);
    const lintCounts = await lintCleanBaseProgram(program, root);
    const flagCounts = Object.entries(STRICT_FLAGS).map(([rule, flag]) => countStrictTypeDiagnostics(program({ [flag]: true }), rule, root));
    return mergeCounts(...flagCounts, lintCounts);
}

function selectRules(counts, rules) {
    const selected = {};
    for (const [file, fileCounts] of Object.entries(counts)) {
        for (const [rule, count] of Object.entries(fileCounts)) {
            if (Object.hasOwn(rules, rule) && count > 0) {
                selected[file] ??= {};
                selected[file][rule] = count;
            }
        }
    }
    return selected;
}

export function compareWithBaseline(current, baseline, rules) {
    const found = selectRules(current, rules);
    const allowed = selectRules(baseline, rules);
    const increases = [];
    const decreases = [];
    for (const file of new Set([...Object.keys(found), ...Object.keys(allowed)])) {
        for (const rule of Object.keys(rules)) {
            const now = found[file]?.[rule] ?? 0;
            const limit = allowed[file]?.[rule] ?? 0;
            if (now > limit) increases.push({ file, rule, found: now, allowed: limit, newFile: !Object.hasOwn(baseline, file) });
            else if (now < limit) decreases.push({ file, rule, found: now, allowed: limit });
        }
    }
    const order = (left, right) => left.file.localeCompare(right.file) || left.rule.localeCompare(right.rule);
    return { increases: increases.sort(order), decreases: decreases.sort(order) };
}

export function lowerBaseline(current, baseline, rules) {
    const { increases } = compareWithBaseline(current, baseline, rules);
    if (increases.length > 0) return { increases, baseline };
    const kept = {};
    for (const [file, fileCounts] of Object.entries(baseline)) {
        for (const [rule, count] of Object.entries(fileCounts)) {
            if (!Object.hasOwn(rules, rule)) {
                kept[file] ??= {};
                kept[file][rule] = count;
            }
        }
    }
    return { increases, baseline: sortBaseline(mergeCounts(kept, selectRules(current, rules))) };
}

export function sortBaseline(baseline) {
    const sorted = {};
    for (const file of Object.keys(baseline).sort()) {
        const rules = Object.keys(baseline[file]).filter(rule => baseline[file][rule] > 0).sort();
        if (rules.length > 0) sorted[file] = Object.fromEntries(rules.map(rule => [rule, baseline[file][rule]]));
    }
    return sorted;
}

export function describeIncrease({ file, rule, found, allowed, newFile }) {
    const where = newFile
        ? `${file}: file nuovo nel cricchetto, ${rule} deve essere 0 e invece è ${found}.`
        : `${file}: ${rule} sale a ${found}, il cricchetto ne ammette ${allowed}.`;
    return `${where} ${ALL_RULES[rule]}`;
}

export function readBaseline(root = ROOT_DIR) {
    return JSON.parse(fs.readFileSync(path.join(root, BASELINE_FILE), 'utf8'));
}

export function ratchetedFilePatterns(rule, baseline = readBaseline()) {
    return Object.keys(baseline)
        .filter(file => (baseline[file][rule] ?? 0) > 0)
        .map(file => file.replace(/[[\](){}*?!+@]/gu, '\\$&'));
}

function writeBaseline(root, baseline) {
    fs.writeFileSync(path.join(root, BASELINE_FILE), `${JSON.stringify(sortBaseline(baseline), null, 2)}\n`);
}

function rulesFor(parts) {
    return Object.assign({}, ...parts.map(part => PARTS[part]));
}

async function countParts(root, parts) {
    const counts = [];
    if (parts.includes('syntax')) counts.push(countSyntaxRepository(root));
    if (parts.includes('types')) counts.push(await countTypesRepository(root));
    return mergeCounts(...counts);
}

function total(counts) {
    return Object.values(counts).reduce((sum, rules) => sum + Object.values(rules).reduce((a, b) => a + b, 0), 0);
}

export async function runRatchet({ root = ROOT_DIR, parts, update = false, log = console.log, error = console.error }) {
    const rules = rulesFor(parts);
    const baseline = readBaseline(root);
    const current = await countParts(root, parts);
    if (update) {
        const lowered = lowerBaseline(current, baseline, rules);
        if (lowered.increases.length > 0) {
            error(['--update abbassa soltanto: alcuni conteggi sono saliti e la baseline resta invariata.',
                ...lowered.increases.map(describeIncrease)].join('\n'));
            return 1;
        }
        writeBaseline(root, lowered.baseline);
        log(`Baseline ${parts.join(' + ')} aggiornata: ${total(selectRules(lowered.baseline, rules))} violazioni ammesse.`);
        return 0;
    }
    const { increases, decreases } = compareWithBaseline(current, baseline, rules);
    if (increases.length > 0) {
        error([`Cricchetto ${parts.join(' + ')}: ${increases.length} conteggi saliti rispetto a ${BASELINE_FILE}.`,
            ...increases.map(describeIncrease)].join('\n'));
        return 1;
    }
    const found = selectRules(current, rules);
    log(`Cricchetto ${parts.join(' + ')}: ${total(found)} violazioni in ${Object.keys(found).length} file, nessun aumento.`);
    if (decreases.length > 0) {
        log(`${decreases.length} conteggi sono scesi: abbassa la baseline con \`${UPDATE_COMMAND} --part ${parts.join(',')}\`.`);
    }
    return 0;
}

export function parseParts(value) {
    const parts = value === 'all' ? Object.keys(PARTS) : value.split(',');
    for (const part of parts) {
        if (!Object.hasOwn(PARTS, part)) throw new Error(`Parte sconosciuta: ${part}. Usa syntax, types o all.`);
    }
    return parts;
}

async function main() {
    const { values } = parseArgs({ options: {
        part: { type: 'string', default: 'all' },
        update: { type: 'boolean', default: false },
    } });
    const started = performance.now();
    process.exitCode = await runRatchet({ parts: parseParts(values.part), update: values.update });
    console.log(`Tempo: ${((performance.now() - started) / 1000).toFixed(1)} s.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) await main();
