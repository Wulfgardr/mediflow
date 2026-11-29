import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import test from 'node:test';

const root = resolve(import.meta.dirname, '..');
const classified: Record<string, string[]> = JSON.parse(readFileSync(join(root, 'lib/backup-encrypted-fields.json'), 'utf8'));
const SOURCE_ROOTS = ['native/MediFlowMac/Sources', 'native/MediFlowAppleApp/Sources'];
const TABLE_BY_PREFIX: Array<[string, string | null]> = [
    ['ProstheticPrescription', 'prosthetic_prescriptions'],
    ['ServicePrescriptionItem', 'service_prescription_items'],
    ['ServicePrescription', 'service_prescriptions'],
    ['Entry', 'entries'],
    ['Patient', 'patients'],
    ['Therapy', 'therapies'],
    ['Checkup', 'checkups'],
    ['Observation', 'observations'],
    ['Attachment', 'attachments'],
    ['Ambulatory', null],
    ['FseDocumentValidation', null],
];
const READ_TYPES_WITHOUT_TABLE = new Set(['HomeBaseDrugSummary', 'HomeBaseExemptionSummary', 'HomeBaseFseValidationSummary',
    'HomeBaseNetworkAiRuntimeSummary', 'HomeBaseServiceCatalogEntrySummary']);

function swiftFiles(directory: string): string[] {
    return readdirSync(directory).flatMap(name => {
        const path = join(directory, name);
        return statSync(path).isDirectory() ? swiftFiles(path) : name.endsWith('.swift') ? [path] : [];
    });
}
function masked(source: string): string {
    const out = source.split('');
    let index = 0;
    const blank = (from: number, to: number) => { for (let at = from; at < to; at++) if (out[at] !== '\n') out[at] = ' '; };
    while (index < source.length) {
        if (source.startsWith('//', index)) { const end = source.indexOf('\n', index); const stop = end === -1 ? source.length : end; blank(index, stop); index = stop; continue; }
        if (source.startsWith('/*', index)) { const end = source.indexOf('*/', index + 2); const stop = end === -1 ? source.length : end + 2; blank(index, stop); index = stop; continue; }
        if (source.startsWith('"""', index)) { const end = source.indexOf('"""', index + 3); const stop = end === -1 ? source.length : end + 3; blank(index + 3, stop - 3); index = stop; continue; }
        if (source[index] === '"') {
            let at = index + 1, depth = 0;
            while (at < source.length) {
                if (source[at] === '\\' && source[at + 1] === '(') { depth++; at += 2; continue; }
                if (source[at] === '\\') { at += 2; continue; }
                if (depth > 0 && source[at] === ')') { depth--; at++; continue; }
                if (depth === 0 && source[at] === '"') break;
                if (source[at] === '\n') break;
                at++;
            }
            blank(index + 1, at); index = at + 1; continue;
        }
        index++;
    }
    return out.join('');
}
const sources = SOURCE_ROOTS.flatMap(directory => swiftFiles(join(root, directory)))
    .map(path => ({ path: relative(root, path), text: masked(readFileSync(path, 'utf8')) }));

function balanced(text: string, open: number, left: string, right: string): string {
    let depth = 0;
    for (let index = open; index < text.length; index++) {
        const char = text[index];
        if (char === left) depth++;
        if (char === right && --depth === 0) return text.slice(open + 1, index);
    }
    throw new Error('Unbalanced Swift source');
}
function topLevel(argumentsText: string): string[] {
    const parts: string[] = [];
    let depth = 0, start = 0;
    for (let index = 0; index < argumentsText.length; index++) {
        const char = argumentsText[index];
        if ('([{'.includes(char)) depth++;
        if (')]}'.includes(char)) depth--;
        if (char === ',' && depth === 0) { parts.push(argumentsText.slice(start, index)); start = index + 1; }
    }
    parts.push(argumentsText.slice(start));
    return parts.map(part => part.trim()).filter(Boolean);
}
function tableOf(typeName: string): string | null | undefined {
    const stem = typeName.replace(/^HomeBase/, '');
    return TABLE_BY_PREFIX.find(([prefix]) => stem.startsWith(prefix))?.[1];
}
function structs(kind: RegExp) {
    return sources.flatMap(({ text }) => [...text.matchAll(/struct (HomeBase\w+)\s*:([^{]*)\{/g)]
        .filter(match => kind.test(match[1]!) && !/CascadeItem/.test(match[1]!))
        .map(match => {
            const body = balanced(text, match.index! + match[0].length - 1, '{', '}');
            const fields = [...body.matchAll(/^\s*public (?:let|var) (\w+)\s*:/gm)].map(field => field[1]!);
            return { name: match[1]!, fields };
        }));
}
const EMPTY = /^(nil|\.omit|\.null|""|\.none)$/;
const SEALED_COPIES = new Set(['MobileVisitEntryPayload']);
type SwiftFunction = { name: string; parameters: string; body: string; start: number; end: number; path: string };
const functions: SwiftFunction[] = sources.flatMap(({ path, text }) => [...text.matchAll(/func (\w+)\s*(?:<[^>]*>)?\(([^)]*)\)[^{]*\{/g)]
    .map(match => {
        const open = match.index! + match[0].length - 1;
        const body = balanced(text, open, '{', '}');
        return { name: match[1]!, parameters: match[2]!, body, start: match.index!, end: open + body.length + 1, path };
    }));
const sealers = new Set<string>();
for (let grown = true; grown;) {
    grown = false;
    for (const fn of functions) {
        const calls = /\bsealField\(|\bsealStructuredField\(|CryptoService\.seal\(|\bencryptField\(/.test(fn.body)
            || [...sealers].some(name => new RegExp(`\\b${name}\\(`).test(fn.body));
        if (calls && !sealers.has(fn.name)) { sealers.add(fn.name); grown = true; }
    }
}
const callsSealer = (expression: string) => [...sealers].some(name => new RegExp(`\\b${name}\\(`).test(expression))
    || /\bseal\w*\(/.test(expression);
function sealedVariables(path: string, index: number): Set<string> {
    const owner = functions.filter(fn => fn.path === path && fn.start < index && index < fn.end).sort((a, b) => b.start - a.start)[0];
    const names = new Set<string>();
    for (const assignment of owner?.body.matchAll(/(\w+)\s*(?::[^=\n]+)?=\s*(?:try\s+)?([^\n;]+)/g) ?? []) {
        if (callsSealer(assignment[2]!)) names.add(assignment[1]!);
    }
    return names;
}
function enclosingStruct(text: string, index: number): string | undefined {
    let found: string | undefined;
    for (const match of text.matchAll(/struct (\w+)[^{]*\{/g)) {
        if (match.index! > index) break;
        const open = match.index! + match[0].length - 1;
        if (open + balanced(text, open, '{', '}').length + 1 > index) found = match[1];
    }
    return found;
}

function writeGaps(): string[] {
    const gaps: string[] = [];
    for (const { name, fields } of structs(/Payload$/)) {
        const table = tableOf(name);
        if (table === undefined) { gaps.push(`${name}: tabella non classificata nella matrice`); continue; }
        if (table === null) continue;
        const protectedFields = fields.filter(field => classified[table]?.includes(field));
        for (const { path, text } of sources) {
            for (const call of text.matchAll(new RegExp(`\\b${name}\\(`, 'g'))) {
                const container = enclosingStruct(text, call.index!);
                if (container === name || (container && SEALED_COPIES.has(container))) continue;
                const sealedNames = sealedVariables(path, call.index!);
                const args = topLevel(balanced(text, call.index! + name.length, '(', ')'));
                for (const arg of args) {
                    const label = /^(\w+)\s*:\s*([\s\S]*)$/.exec(arg);
                    if (!label || !protectedFields.includes(label[1]!)) continue;
                    const value = label[2]!.trim();
                    if (EMPTY.test(value) || /^sealed\w*$/i.test(value) || callsSealer(value) || [...sealedNames].some(variable => new RegExp(`\\b${variable}\\b`).test(value))) continue;
                    const line = text.slice(0, call.index).split('\n').length;
                    gaps.push(`scrittura ${table}.${label[1]} in chiaro: ${name} (${path}:${line})`);
                }
            }
        }
    }
    return [...new Set(gaps)].sort();
}

function readGaps(): string[] {
    const gaps: string[] = [];
    for (const { name, fields } of structs(/(Summary|Detail)$/)) {
        if (READ_TYPES_WITHOUT_TABLE.has(name)) continue;
        const table = tableOf(name);
        if (!table) { gaps.push(`${name}: tabella non classificata nella matrice`); continue; }
        const owners = functions.filter(fn => new RegExp(`:\\s*${name}\\b`).test(fn.parameters));
        for (const field of fields.filter(candidate => classified[table]?.includes(candidate))) {
            const opened = owners.some(fn => new RegExp(`(?:string|structured|resolve\\w*Field|decrypt\\w*|open\\w*)\\(\\s*\\w+\\.${field}\\b`).test(fn.body));
            if (!opened) gaps.push(`lettura ${table}.${field} non aperta: ${name}`);
        }
    }
    return [...new Set(gaps)].sort();
}

test('every mobile write of a classified field is sealed and every classified field read is opened', () => {
    const gaps = [...writeGaps(), ...readGaps()];
    if (process.env.MOBILE_ENCRYPTED_FIELDS_MATRIX_OUT) process.stdout.write(`${JSON.stringify(gaps, null, 2)}\n`);
    assert.deepEqual(gaps, []);
});

const EDIT_MODEL = 'native/MediFlowMac/Sources/MediFlowAppleShared/AppleFoundation/PairedPatientsWorkspaceModel.swift';
const PAYLOAD_BUILDERS = new Set([EDIT_MODEL, 'native/MediFlowMac/Sources/MediFlowAppleShared/HomeBasePatientsClient.swift']);
const EDIT_MATRIX = readFileSync(join(root, 'native/MediFlowMac/Tests/MediFlowAppleSharedTests/UnreadableFieldEditMatrixTests.swift'), 'utf8');
const ROUTE_OF_TABLE: Record<string, string> = {
    patients: '/patients/', entries: '/entries/', therapies: '/therapies/', checkups: '/checkups/', observations: '/observations/',
    service_prescriptions: '/service-prescriptions/', service_prescription_items: '/service-prescriptions/',
    prosthetic_prescriptions: '/prosthetic-prescriptions/', attachments: '/attachments/',
};

function editGaps(): string[] {
    const gaps: string[] = [];
    for (const { name, fields } of structs(/(Update|SoftDelete|Restore)Payload$/)) {
        const table = tableOf(name);
        if (!table || !fields.some(field => classified[table]?.includes(field))) continue;
        const sites = sources.filter(({ text }) => new RegExp(`\\b${name}\\(`).test(text))
            .filter(({ text }) => [...text.matchAll(new RegExp(`\\b${name}\\(`, 'g'))].some(call => enclosingStruct(text, call.index!) !== name));
        for (const site of sites.filter(({ path }) => !PAYLOAD_BUILDERS.has(path))) gaps.push(`${name} costruito fuori dal modello e dal client condivisi: ${site.path}`);
        if (sites.length > 0 && !EDIT_MATRIX.includes(ROUTE_OF_TABLE[table]!)) gaps.push(`${name}: nessuna riga nella matrice dei campi illeggibili`);
    }
    if (structs(/^HomeBaseAttachment\w*(Update|Patch)Payload$/).length > 0) gaps.push('allegati: esiste un payload di modifica non coperto dalla matrice');
    for (const { path, text } of sources.filter(({ path }) => PAYLOAD_BUILDERS.has(path))) {
        for (const idiom of ['userInterfaceIdiom', 'horizontalSizeClass', 'verticalSizeClass', 'MobilePatientSpread']) {
            if (text.includes(idiom)) gaps.push(`${path} distingue l'idioma: ${idiom}`);
        }
    }
    return gaps.sort();
}

test('every edit payload with a classified field is built by the shared model and client, the same on iPhone, iPad and Duo, and has a row in the unreadable-field matrix', () => {
    assert.deepEqual(editGaps(), []);
});
