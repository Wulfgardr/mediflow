#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import nameLabels from './fixtures/public-name-labels.json' with { type: 'json' };

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TEXT_EXTENSIONS = new Set([
    '.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.json', '.md', '.txt',
    '.rs', '.swift', '.py', '.yml', '.yaml', '.csv', '.html', '.css', '.sh',
    '.bash', '.c', '.cmd', '.command', '.h', '.mdx', '.jsonl', '.svg', '.ps1', '.sql', '.toml', '.xml', '.zsh',
]);

const SKIP_PATHS = new Set([
    'package-lock.json',
    'Cargo.lock',
    'assets/reference-data/lombardia/nomenclatore-regionale.csv',
    'assets/reference-data/lombardia/esenzioni-prestazioni.csv',
    'assets/reference-data/loinc/esami-laboratorio-it.csv',
    'assets/reference-data/loinc/unita-ucum-it.csv',
]);

const MARKER_RULE = 'PERSONAL_AGENT_MARKER';
const INSTRUCTIONS_RULE = 'TRACKED_AGENT_INSTRUCTIONS';
const HOME_IMPORT_RULE = 'PERSONAL_HOME_IMPORT';
const LEGACY_MARKER_REVISION = '95d373b7b620be5cea30c44b9b537d7230de423f';
const MARKER_PATTERN = '@[Cc][Oo][Dd][Ee][Xx]([^[:alnum:]_]|$)';
const personalMarker = /@(?:codex)\b/iu;
const agentPath = /(?:^|\/)(?:agents(?:\.override)?\.md|claude\.md|gemini\.md|\.cursorrules|\.cursor|\.agents)(?:\/|$)/iu;
const HOME_PATH_HINT = '(/Users/|/home/|~/|HOME|USERPROFILE|Users[[:punct:]])';
const homeImport = /(?:\b(?:from|import|require|source|include|extends)\b|@|\]\(|(?:^|\s)\.)[\t :='"`(<]*(?:~[/\\]|\$\{?HOME\}?[/\\]|\$env:USERPROFILE[/\\]|%USERPROFILE%[/\\]|(?:[A-Z]:[/\\]Users[/\\]|\/(?:Users|home)\/))/iu;

function decodeTokens(encodedList) {
    return encodedList.map((entry) => Buffer.from(entry, 'base64').toString('utf8'));
}

const FACILITY_TOKENS = decodeTokens([
    'RmF0ZWJlbmVmcmF0ZWxsaQ==',
    'RkJG',
    'T3NwZWRhbGUgU2FjY28=',
    'THVpZ2kgU2FjY28=',
    'U2FuIFJhZmZhZWxl',
    'TmlndWFyZGE=',
    'SHVtYW5pdGFz',
    'QXV4b2xvZ2ljbw==',
    'U2FudGFnb3N0aW5v',
    'U3lubGFi',
    'QmlhbmFsaXNp',
    'Q2VyYmE=',
    'TGlmZWJyYWlu',
    'T3NwZWRhbGUgQnV6emk=',
    'TWFjZWRvbmlvIE1lbGxvbmk=',
    'R2FsZWF6emk=',
    'TW9uemlubw==',
    'TXVsdGlNZWRpY2E=',
    'Q2VudHJvIERpYWdub3N0aWNvIEl0YWxpYW5v',
]);

const REAL_DOC_FINGERPRINTS = decodeTokens([
    'UmVmZXJ0b0NpdHRhZGlubw==',
]);

const escapeRegex = literal => literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');

function literalPatterns(id, tokens) {
    return tokens.map(token => ({ id, regex: new RegExp(String.raw`\b${escapeRegex(token)}\b`, 'iu') }));
}

const REAL_FEEDING_PATTERNS = [
    /\b(?:sulle|sui|su)\s+\d+\s+(?:ricett[ae]|refert[io]|document[io]|promemoria)\b/iu,
    /\bricett[ae]\s+(?:bianch[ae]\s+)?reali\b/iu,
    /\bpromemoria\s+reali\b/iu,
];

const NEGATIVE_POLICY_CONTEXT = /\b(?:nessun[oa]?|non\s+(?:provat|verificat|allegar|usar|introdurr|eseguit|son[oa]\s+stat)|senza|esclus[ioae]|vietat[ioae]|mai|fuori\s+da\s+git)\b/iu;

const SACCO_SIGNAL_PATTERN = /['"`]sacco['"`]/iu;

const QUOTED_JOIN = /["'`]\s*(?:(,)|\+)\s*["'`]/gu;
const LOOKALIKES = {
    А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', У: 'Y',
    Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
};
const LOOKALIKE = new RegExp('[' + Object.keys(LOOKALIKES).join('') + ']', 'giu');
const GAP = String.raw`(?:[ ._\t\r\n,‐‑–—-]{0,3}|${QUOTED_JOIN.source})`;
const LETTER = `[A-Z]${GAP}`;
const DIGIT = `[\\dLMNPQRSTUVIO]${GAP}`;
const CANDIDATE = `(?:${LETTER}){6}(?:${DIGIT}){2}[A-EHLMPRST]${GAP}(?:${DIGIT}){2}${LETTER}(?:${DIGIT}){3}[A-Z]`;
const CODE_LAYOUT = /^(?:[A-Z\d]{6}(?:[^a-zA-Z\d]{0,3}[A-Z\d]{5}){2}|[a-z\d]{16}|[A-Za-z\d]{8}[ ,][A-Za-z\d]{8}|[A-Za-z\d]{6}[ ,][A-Za-z\d]{5}[ ,][A-Za-z\d]{4}[ ,][A-Za-z]|(?=.*\d)[a-zA-Z\d]{16}|(?:[a-zA-Z\d][^a-zA-Z\d]{1,3}){15}[a-zA-Z\d])$/u;
const LITERAL_CODE = /^[A-Z]{6}[\dLMNPQRSTUV]{2}[A-EHLMPRST][\dLMNPQRSTUV]{2}[A-Z][\dLMNPQRSTUV]{3}[A-Z]$/iu;
const PATIENT_IDENTIFIERS = [
    { id: 'PATIENT_TAX_CODE', regex: new RegExp(`(?<![A-Z\\d])(?:${CANDIDATE}|[A-Z]{4,8}\\d{2}[A-Z]\\d{2}[A-Z]\\d{3}[A-Z])(?![A-Z\\d])`, 'giu') },
    { id: 'PATIENT_DOCUMENT_NUMBER', regex: /(?<![A-Z\d])(?:80380\d{15}|\d{3}(?:[A-Z][A-Z\d]|\d[A-Z])\d{10})(?![A-Z\d])/giu },
    { id: 'PATIENT_TEMPORARY_ID', regex: new RegExp(`(?<![A-Z\\d])(?:S${GAP}T${GAP}P|E${GAP}N${GAP}I)(?:${GAP}\\d){13}(?![A-Z\\d])`, 'giu') },
];

const NAME_LITERAL = /(?<![\w$])["'`]?(?:(?:patient_?)?(?:first|last|given|family|full)_?name|patient_?name|(?:nome|cognome)_?paziente|cognome)["'`]?\s*[:=]\s*(["'`])((?:\\[^\n]|(?!\1)[^\\\r\n])*)\1/giu;
const GENERIC_NAME = /^(?:(?:generic[oaie]|caso|esempio|prova|demo|case|test|paziente|persona|nome|cognome)(?:[ _-]?\d{1,5})?)?$/iu;
const REVIEWED_NAME = new RegExp('^(?:' + Object.values(nameLabels).flat().map(RegExp.escape).join('|') + ')$|' + GENERIC_NAME.source, 'iu');

function identifierViolations(text, file) {
    const unescaped = text.replace(/\\(?:x[\da-f]{2}|u(?:[\da-f]{4}|\{(?:10[\da-f]{4}|[\da-f]{1,5})\}))/giu,
        escape => String.fromCodePoint(Number.parseInt(escape.replace(/[^a-f\d]/giu, ''), 16)));
    const normalized = unescaped.replace(/[\p{Default_Ignorable_Code_Point}\p{Cf}]/gu, '').normalize('NFKC').replace(/\\[nrt]/gu, ' ');
    const folded = normalized.replace(LOOKALIKE, letter => LOOKALIKES[letter.toUpperCase()]);
    const violations = [...normalized.matchAll(NAME_LITERAL)]
        .filter(([, , value]) => !REVIEWED_NAME.test(value.trim()))
        .map(match => ({ file, line: normalized.slice(0, match.index).split('\n').length, rule: 'PATIENT_NAME_LITERAL' }));
    for (const { id, regex } of PATIENT_IDENTIFIERS) {
        let line = 1, offset = 0;
        for (const match of folded.matchAll(regex)) {
            const value = match[0].replace(QUOTED_JOIN, '$1');
            const structured = CODE_LAYOUT.test(value) && LITERAL_CODE.test(value.replace(/[^A-Z\d]/giu, ''));
            if (!structured && value.replace(/\D/gu, '').length < 4) continue;
            line += normalized.slice(offset, match.index).split('\n').length - 1;
            offset = match.index;
            violations.push({ file, line, rule: id });
        }
    }
    return violations;
}

export function assertSafeDemoText(text) {
    if (identifierViolations(text, 'screenshot').length) throw new Error('An identifier is visible in the demonstration.');
}

const PUBLIC_PATTERNS = [
    ...literalPatterns('REAL_FACILITY_OR_ROLE', FACILITY_TOKENS),
    ...literalPatterns('REAL_DOCUMENT_FINGERPRINT', REAL_DOC_FINGERPRINTS),
    { id: 'REAL_FACILITY_OR_ROLE', regex: SACCO_SIGNAL_PATTERN },
];

const DEMO_PATTERNS = [
    [/\/AppleFoundationDemoMode\.swift$/u,
        /\bfirst:\s*"(?!Demo(?: Patient)?")|\blast:\s*"(?!Case (?:with a longer label )?\d{3}")/u],
    [/^scripts\/capture-readme-screenshots\.mjs$/u,
        /\bfirstName:\s*["'](?!Demo["'])|\blastName:\s*["'](?!Case \d{3}["'])/u],
].map(([file, regex]) => ({ file, regex, id: 'DEMO_PATIENT_NAME' }));

export function scanTextForPublicSanitization(text, label, { includeMarker = true } = {}) {
    const violations = identifierViolations(text, label);
    const patterns = PUBLIC_PATTERNS.concat(DEMO_PATTERNS.filter(rule => rule.file.test(label)));
    for (const [index, line] of text.split(/\r?\n/u).entries()) {
        const lineNumber = index + 1;
        if (includeMarker && personalMarker.test(line)) violations.push({ file: label, line: lineNumber, rule: MARKER_RULE });
        if (homeImport.test(line)) violations.push({ file: label, line: lineNumber, rule: HOME_IMPORT_RULE });

        for (const rule of patterns.filter(pattern => pattern.regex.test(line))) {
            violations.push({ file: label, line: lineNumber, rule: rule.id });
        }
        if (REAL_FEEDING_PATTERNS.some(regex => regex.test(line)) && !NEGATIVE_POLICY_CONTEXT.test(line)) {
            violations.push({ file: label, line: lineNumber, rule: 'REAL_DOCUMENT_FEEDING_EVIDENCE' });
        }
    }
    return violations;
}

function git(root, args, allowNoMatches = false) {
    try {
        return execFileSync('git', args, { cwd: root, encoding: 'utf8', maxBuffer: 20 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
        if (allowNoMatches && error.status === 1) return '';
        throw error;
    }
}

function markerLines(root, revision) {
    const prefix = revision ? `${revision}:` : '';
    const output = git(root, ['grep', '-I', '-n', '-z', '-E', '-e', MARKER_PATTERN, ...(revision ? [revision] : []), '--'], true);
    return Array.from(output.matchAll(/([^\0]+)\0(\d+)\0([^\n]*)\n/gu), ([, name, line, text]) => ({
        file: name.slice(prefix.length), line: Number(line), text: text.replace(/\r$/u, ''),
    }));
}

function checkPersonalMarkers(root) {
    const current = markerLines(root);
    if (!current.length) return [];
    const legacy = new Map();
    const baseline = spawnSync('git', ['cat-file', '-e', `${LEGACY_MARKER_REVISION}^{commit}`], { cwd: root, stdio: 'ignore' });
    if (baseline.error) throw baseline.error;
    if (baseline.status === 0) {
        for (const { file, text } of markerLines(root, LEGACY_MARKER_REVISION)) {
            const key = `${file}\0${text}`;
            legacy.set(key, (legacy.get(key) ?? 0) + 1);
        }
    }
    return current.flatMap(({ file, line, text }) => {
        const key = `${file}\0${text}`;
        const count = legacy.get(key) ?? 0;
        if (!count) return [{ file, line, rule: MARKER_RULE }];
        legacy.set(key, count - 1);
        return [];
    });
}

function printViolation({ file, line, rule }) {
    const location = line ? `${file}:${line}` : file;
    const hint = [MARKER_RULE, INSTRUCTIONS_RULE, HOME_IMPORT_RULE].includes(rule)
        ? ' Tieni istruzioni, riferimenti e note personali fuori da Git.'
        : '';
    process.stderr.write(`${rule}: ${location}${hint}\n`);
}

export function checkRepositoryPublicSanitization(root = ROOT_DIR) {
    const files = new Set(git(root, ['ls-files', '-z']).split('\0').filter(Boolean));
    const possibleHomeImports = new Set(git(root, ['grep', '-I', '-l', '-z', '-E', '-e', HOME_PATH_HINT, '--'], true).split('\0'));
    const violations = checkPersonalMarkers(root);
    let scannedFiles = 0;

    for (const relPath of files) {
        if (identifierViolations(relPath, relPath).length) {
            violations.push({ file: '[percorso riservato]', rule: 'PATIENT_IDENTIFIER_IN_PATH' });
            continue;
        }
        if (relPath !== '.agents/plugins/marketplace.json' && agentPath.test(relPath)) {
            violations.push({ file: relPath, rule: INSTRUCTIONS_RULE });
            continue;
        }
        if (SKIP_PATHS.has(relPath)) continue;
        const ext = path.extname(relPath).toLowerCase();
        if (!TEXT_EXTENSIONS.has(ext) && !possibleHomeImports.has(relPath)) continue;
        const fullPath = path.join(root, relPath);
        if (!fs.lstatSync(fullPath, { throwIfNoEntry: false })?.isFile()) continue;
        scannedFiles += 1;
        const content = fs.readFileSync(fullPath, 'utf8');
        violations.push(...scanTextForPublicSanitization(content, relPath, { includeMarker: false }));
    }

    return { scannedFiles, violations };
}

function main(argv) {
    if (argv.includes('--stdin')) {
        const labelIndex = argv.indexOf('--label');
        const label = labelIndex >= 0 && argv[labelIndex + 1] ? argv[labelIndex + 1] : 'stdin';
        const input = fs.readFileSync(0, 'utf8');
        const violations = scanTextForPublicSanitization(input, label);
        if (violations.length > 0) {
            for (const violation of violations) printViolation(violation);
            process.exit(1);
        }
        console.log(`Public sanitization check (${label}): clean.`);
        return;
    }

    const result = checkRepositoryPublicSanitization(ROOT_DIR);
    if (result.violations.length > 0) {
        for (const violation of result.violations) printViolation(violation);
        process.stderr.write(`Public sanitization failed: ${result.violations.length} violation(s) across ${result.scannedFiles} files.\n`);
        process.exit(1);
    }
    console.log(`Public sanitization check: ${result.scannedFiles} tracked files clean.`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    main(process.argv.slice(2));
}
