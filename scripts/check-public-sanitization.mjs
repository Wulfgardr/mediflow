#!/usr/bin/env node

import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const TEXT_EXTENSIONS = new Set([
    '.ts', '.tsx', '.mts', '.js', '.mjs', '.cjs', '.json', '.md', '.txt',
    '.rs', '.swift', '.py', '.yml', '.yaml', '.csv', '.html', '.css', '.sh',
    '.bash', '.c', '.cmd', '.command', '.h', '.mdx', '.ps1', '.sql', '.toml', '.xml', '.zsh',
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
const LEGACY_MARKER_REVISION = 'e1af44f114a0fab77f3698bdfc776ea4438b824b';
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

function escapeRegex(literal) {
    return literal.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/\s+/gu, '\\s+');
}

const FACILITY_PATTERNS = FACILITY_TOKENS.map((token) => ({
    id: 'REAL_FACILITY_OR_ROLE',
    regex: new RegExp(String.raw`\b${escapeRegex(token)}\b`, 'iu'),
}));

const FINGERPRINT_PATTERNS = REAL_DOC_FINGERPRINTS.map((token) => ({
    id: 'REAL_DOCUMENT_FINGERPRINT',
    regex: new RegExp(String.raw`\b${escapeRegex(token)}\b`, 'iu'),
}));

const REAL_FEEDING_PATTERNS = [
    {
        id: 'REAL_DOCUMENT_FEEDING_EVIDENCE',
        regex: /\b(?:sulle|sui|su)\s+\d+\s+(?:ricett[ae]|refert[io]|document[io]|promemoria)\b/iu,
    },
    {
        id: 'REAL_DOCUMENT_FEEDING_EVIDENCE',
        regex: /\bricett[ae]\s+(?:bianch[ae]\s+)?reali\b/iu,
    },
    {
        id: 'REAL_DOCUMENT_FEEDING_EVIDENCE',
        regex: /\bpromemoria\s+reali\b/iu,
    },
];

const NEGATIVE_POLICY_CONTEXT = /\b(?:nessun[oa]?|non\s+(?:provat|verificat|allegar|usar|introdurr|eseguit|son[oa]\s+stat)|senza|esclus[ioae]|vietat[ioae]|mai|fuori\s+da\s+git)\b/iu;

const SACCO_SIGNAL_PATTERN = /['"`]sacco['"`]/iu;

export function scanTextForPublicSanitization(text, label, { includeMarker = true } = {}) {
    const violations = [];
    const lines = text.split(/\r?\n/u);
    for (let index = 0; index < lines.length; index += 1) {
        const line = lines[index];
        const lineNumber = index + 1;
        if (includeMarker && personalMarker.test(line)) violations.push({ file: label, line: lineNumber, rule: MARKER_RULE });
        if (homeImport.test(line)) violations.push({ file: label, line: lineNumber, rule: HOME_IMPORT_RULE });

        for (const rule of FACILITY_PATTERNS) {
            if (rule.regex.test(line)) {
                violations.push({ file: label, line: lineNumber, rule: rule.id });
            }
        }
        if (SACCO_SIGNAL_PATTERN.test(line)) {
            violations.push({ file: label, line: lineNumber, rule: 'REAL_FACILITY_OR_ROLE' });
        }
        for (const rule of FINGERPRINT_PATTERNS) {
            if (rule.regex.test(line)) {
                violations.push({ file: label, line: lineNumber, rule: rule.id });
            }
        }
        for (const rule of REAL_FEEDING_PATTERNS) {
            if (rule.regex.test(line) && !NEGATIVE_POLICY_CONTEXT.test(line)) {
                violations.push({ file: label, line: lineNumber, rule: rule.id });
            }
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
