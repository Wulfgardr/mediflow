#!/usr/bin/env node

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const REGISTRY_PATH = 'docs/difetti/registro.json';
const STATI = new Set(['provato', 'non_catturato', 'fuori_portata']);
const CLASS_KEYS = new Set(['invariante', 'condizione', 'proprieta', 'modelli']);
const DEFECT_KEYS = new Set(['sha', 'classe', 'stato', 'proprieta', 'seme', 'motivo']);
const ROOT_KEYS = new Set(['schemaVersion', 'classi', 'difetti']);
const FAST_CHECK_IMPORT = /^import\s[^;]*?\bfrom\s+['"]fast-check['"]/mu;
const SOURCE_FILE = /\.(?:[cm]?[jt]sx?)$/u;

export function testTitles(source) {
    const titles = new Set();
    const pattern = /\b(?:test|it)\s*\(\s*(['"`])((?:\\.|(?!\1)[^\\])*)\1/gu;
    for (const match of source.matchAll(pattern)) titles.add(match[2]);
    return titles;
}

function splitReference(reference) {
    if (typeof reference !== 'string') return null;
    const at = reference.indexOf('#');
    if (at <= 0 || at === reference.length - 1) return null;
    return { file: reference.slice(0, at), title: reference.slice(at + 1) };
}

function isPlainObject(value) {
    return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function unknownKeys(value, allowed) {
    return Object.keys(value).filter(key => !allowed.has(key));
}

function coveredClasses(registry) {
    if (!isPlainObject(registry?.classi)) return new Set();
    return new Set(Object.entries(registry.classi)
        .filter(([, value]) => Array.isArray(value?.proprieta) && value.proprieta.length > 0)
        .map(([id]) => id));
}

function provenDefects(registry) {
    if (!Array.isArray(registry?.difetti)) return new Map();
    return new Map(registry.difetti.filter(defect => defect?.stato === 'provato').map(defect => [defect.sha, defect.classe]));
}

export function checkRegistry(registry, { readFile, propertyFiles = [], baseRegistry = null }) {
    const problems = [];
    const titlesByFile = new Map();
    const referencedFiles = new Set();

    function resolveReference(reference, where) {
        const parts = splitReference(reference);
        if (!parts) {
            problems.push(`${where}: riferimento «${reference}» non nel formato file#nome del test.`);
            return false;
        }
        if (!titlesByFile.has(parts.file)) {
            const source = readFile(parts.file);
            titlesByFile.set(parts.file, source === null ? null : { titles: testTitles(source), fastCheck: FAST_CHECK_IMPORT.test(source) });
        }
        const entry = titlesByFile.get(parts.file);
        if (entry === null) {
            problems.push(`${where}: il file ${parts.file} non esiste.`);
            return false;
        }
        referencedFiles.add(parts.file);
        if (!entry.fastCheck) problems.push(`${where}: ${parts.file} non importa fast-check.`);
        if (!entry.titles.has(parts.title)) {
            problems.push(`${where}: nessun test «${parts.title}» in ${parts.file}.`);
            return false;
        }
        return true;
    }

    if (!isPlainObject(registry)) return ['Il registro non è un oggetto JSON.'];
    if (registry.schemaVersion !== 1) problems.push(`schemaVersion deve essere 1, trovato ${JSON.stringify(registry.schemaVersion)}.`);
    for (const key of unknownKeys(registry, ROOT_KEYS)) problems.push(`Chiave sconosciuta nel registro: ${key}.`);

    const classes = isPlainObject(registry.classi) ? registry.classi : {};
    if (!isPlainObject(registry.classi)) problems.push('classi deve essere un oggetto.');
    for (const [id, value] of Object.entries(classes)) {
        const where = `classe ${id}`;
        if (!/^K[1-9]\d*$/u.test(id)) problems.push(`${where}: identificativo non nel formato K<n>.`);
        if (!isPlainObject(value)) {
            problems.push(`${where}: non è un oggetto.`);
            continue;
        }
        for (const key of unknownKeys(value, CLASS_KEYS)) problems.push(`${where}: chiave sconosciuta ${key}.`);
        if (typeof value.invariante !== 'string' || value.invariante.trim() === '') problems.push(`${where}: invariante mancante.`);
        const conditions = value.condizione;
        if (!Array.isArray(conditions) || conditions.some(item => !Number.isInteger(item) || item < 1 || item > 6)
            || new Set(conditions).size !== conditions.length) {
            problems.push(`${where}: condizione deve elencare condizioni bloccanti distinte fra 1 e 6.`);
        }
        if (!Array.isArray(value.proprieta) || value.proprieta.length === 0) {
            problems.push(`${where}: nessuna proprietà collegata.`);
        } else {
            if (new Set(value.proprieta).size !== value.proprieta.length) problems.push(`${where}: proprietà ripetute.`);
            value.proprieta.forEach(reference => resolveReference(reference, where));
        }
        if (!Array.isArray(value.modelli)) problems.push(`${where}: modelli deve essere un elenco.`);
        else for (const model of value.modelli) {
            if (typeof model !== 'string' || !model.startsWith('docs/formal/') || !model.endsWith('.tla')) {
                problems.push(`${where}: modello «${model}» non è un file .tla in docs/formal/.`);
            } else if (readFile(model) === null) {
                problems.push(`${where}: il modello ${model} non esiste.`);
            }
        }
    }

    const defects = Array.isArray(registry.difetti) ? registry.difetti : [];
    if (!Array.isArray(registry.difetti)) problems.push('difetti deve essere un elenco.');
    const seen = new Set();
    defects.forEach((defect, index) => {
        const where = `difetto ${isPlainObject(defect) && typeof defect.sha === 'string' ? defect.sha.slice(0, 10) : `#${index}`}`;
        if (!isPlainObject(defect)) {
            problems.push(`${where}: non è un oggetto.`);
            return;
        }
        for (const key of unknownKeys(defect, DEFECT_KEYS)) problems.push(`${where}: chiave sconosciuta ${key}.`);
        if (typeof defect.sha !== 'string' || !/^[0-9a-f]{40}$/u.test(defect.sha)) problems.push(`${where}: sha deve essere un commit completo di 40 cifre esadecimali.`);
        else if (seen.has(defect.sha)) problems.push(`${where}: sha ripetuto.`);
        else seen.add(defect.sha);
        if (!STATI.has(defect.stato)) problems.push(`${where}: stato «${defect.stato}» non ammesso.`);
        const cls = Object.hasOwn(classes, defect.classe) ? classes[defect.classe] : null;
        if (!cls) problems.push(`${where}: classe «${defect.classe}» assente dal registro.`);
        if (defect.stato === 'provato') {
            if (!Number.isSafeInteger(defect.seme) || defect.seme <= 0) problems.push(`${where}: un difetto provato richiede un seme intero positivo.`);
            if (typeof defect.proprieta !== 'string') problems.push(`${where}: un difetto provato richiede la proprietà che lo cattura.`);
            else if (cls && !(Array.isArray(cls.proprieta) && cls.proprieta.includes(defect.proprieta))) {
                problems.push(`${where}: la proprietà non appartiene alla classe ${defect.classe}.`);
            } else if (cls) {
                resolveReference(defect.proprieta, where);
            }
        }
        if (defect.stato === 'fuori_portata' && (typeof defect.motivo !== 'string' || defect.motivo.trim() === '')) {
            problems.push(`${where}: un difetto fuori portata richiede un motivo.`);
        }
    });

    for (const file of propertyFiles) {
        if (!referencedFiles.has(file)) problems.push(`${file} usa fast-check ma nessuna classe del registro lo cita.`);
    }

    if (baseRegistry) {
        const current = coveredClasses(registry);
        for (const id of coveredClasses(baseRegistry)) {
            if (!current.has(id)) problems.push(`classe ${id}: era coperta da proprietà e le ha perse tutte.`);
        }
        const proven = provenDefects(registry);
        for (const [sha, cls] of provenDefects(baseRegistry)) {
            if (!proven.has(sha)) problems.push(`difetto ${sha.slice(0, 10)}: era provato e non lo è più.`);
            else if (proven.get(sha) !== cls) problems.push(`difetto ${sha.slice(0, 10)}: era provato in ${cls}, ora in ${proven.get(sha)}.`);
        }
    }
    return problems;
}

export function summarize(registry) {
    const classes = Object.values(registry.classi ?? {});
    const references = new Set(classes.flatMap(value => value.proprieta ?? []));
    const files = new Set([...references].map(reference => reference.slice(0, reference.indexOf('#'))));
    const proven = (registry.difetti ?? []).filter(defect => defect.stato === 'provato').length;
    return `${classes.length} classi, ${(registry.difetti ?? []).length} difetti (${proven} provati), ${references.size} proprietà in ${files.size} file`;
}

function repositoryReader(root) {
    return (relative) => {
        const absolute = path.resolve(root, relative);
        if (!absolute.startsWith(root + path.sep)) return null;
        try {
            return fs.readFileSync(absolute, 'utf8');
        } catch {
            return null;
        }
    };
}

function trackedPropertyFiles(root, readFile) {
    const listed = execFileSync('git', ['ls-files', '-z'], { cwd: root, encoding: 'utf8' }).split('\0');
    return listed.filter(file => SOURCE_FILE.test(file) && !file.startsWith('node_modules/'))
        .filter(file => FAST_CHECK_IMPORT.test(readFile(file) ?? ''))
        .sort();
}

function readBaseRegistry(root, ref) {
    try {
        execFileSync('git', ['rev-parse', '--verify', '--quiet', `${ref}^{commit}`], { cwd: root, stdio: 'ignore' });
    } catch {
        throw new Error(`Riferimento di base ${ref} non disponibile.`);
    }
    try {
        return JSON.parse(execFileSync('git', ['show', `${ref}:${REGISTRY_PATH}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }));
    } catch {
        return null;
    }
}

function verifyCommits(root, registry) {
    return (registry.difetti ?? []).filter(defect => {
        try {
            execFileSync('git', ['cat-file', '-e', `${defect.sha}^{commit}`], { cwd: root, stdio: 'ignore' });
            return false;
        } catch {
            return true;
        }
    }).map(defect => `difetto ${defect.sha.slice(0, 10)}: commit non presente nella storia locale.`);
}

function main(argv) {
    const baseIndex = argv.indexOf('--base-ref');
    const baseRef = baseIndex >= 0 ? argv[baseIndex + 1] : null;
    const readFile = repositoryReader(ROOT_DIR);
    const source = readFile(REGISTRY_PATH);
    if (source === null) {
        console.error(`check:defect-registry: ${REGISTRY_PATH} mancante.`);
        return 1;
    }
    const registry = JSON.parse(source);
    const baseRegistry = baseRef ? readBaseRegistry(ROOT_DIR, baseRef) : null;
    const problems = [
        ...checkRegistry(registry, { readFile, propertyFiles: trackedPropertyFiles(ROOT_DIR, readFile), baseRegistry }),
        ...(argv.includes('--verify-commits') ? verifyCommits(ROOT_DIR, registry) : []),
    ];
    if (problems.length > 0) {
        console.error(`check:defect-registry: ${problems.length} problemi in ${REGISTRY_PATH}`);
        for (const problem of problems) console.error(`- ${problem}`);
        return 1;
    }
    console.log(`check:defect-registry: ok, ${summarize(registry)}${baseRegistry ? `, nessuna copertura persa rispetto a ${baseRef}` : ''}.`);
    return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
    process.exitCode = main(process.argv.slice(2));
}
