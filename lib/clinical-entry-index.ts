import type { ParsedAifaDrug } from './aifa-catalog';
import type { ExemptionImportRow } from './exemption-import-contract';
import type { WhoCatalogEntry } from './reference-data/icd11-embedded-parser';
import { ICD11_ITALIAN_LEXICON, ICD11_ITALIAN_LEXICON_RELEASE } from './reference-data/icd11-italian-lexicon';
import { isWhoCanonicalMmsUri } from './reference-data/icd11-who-local-contract';
import type { ProstheticsEntry } from './reference-data/prosthetics-catalog-contract';
import type { ScaleCatalog } from './scale-catalog';

export type ClinicalCatalogs = {
    diagnoses: readonly Pick<WhoCatalogEntry, 'code' | 'uri'>[];
    drugs: readonly Pick<ParsedAifaDrug, 'aic' | 'atc' | 'name' | 'activePrinciple'>[];
    prosthetics: readonly Pick<ProstheticsEntry, 'id' | 'code' | 'codeSystem' | 'description'>[];
    exemptions: readonly Pick<ExemptionImportRow, 'code' | 'description'>[];
    scales: readonly Pick<ScaleCatalog['scales'][number], 'id' | 'title'>[];
};

export type ClinicalCategory = 'diagnosis' | 'drug' | 'prosthetic' | 'exemption' | 'scale';
export type CatalogTerm = {
    category: ClinicalCategory;
    code: string;
    codeSystem: string;
    label: string;
    catalogId: string;
};
type MissingScale = { category: 'scale'; code: null; label: string };
export type IndexedTerm = CatalogTerm | MissingScale;

export function clinicalWords(text: string) {
    let previousEnd = 0;
    return Array.from(text.matchAll(/[\p{L}\p{N}][\p{L}\p{M}\p{N}]*/gu), match => {
        const word = match[0].normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
        const separator = text.slice(previousEnd, match.index);
        const end = match.index + match[0].length;
        previousEnd = end;
        const continuation = /^\.+$/u.test(separator) ? separator + word : /[.!?;:\n]/u.test(separator) ? null : word;
        return { word, continuation, start: match.index, end };
    });
}

type TermNode = { children: Map<string, TermNode>; terms: Map<string, IndexedTerm> };
function node(): TermNode {
    return { children: new Map(), terms: new Map() };
}

const scaleAliases: Readonly<Record<string, readonly string[]>> = {
    'tinetti-poma28-v1': ['Tinetti', 'POMA', 'POMA-28', 'Scala Tinetti'],
    adl: ['Katz', 'Indice di Katz', 'ADL/Katz'],
    iadl: ['Lawton', 'Indice di Lawton', 'Lawton e Brody'],
    mmse: ['Folstein', 'Mini Mental State Examination', 'Mini Mental'],
    gds: ['GDS-15', 'Geriatric Depression Scale'],
};

const deviceNames = [
    ['carrozzina', 'carrozzine'], ['deambulatore', 'deambulatori'],
    ['materasso antidecubito', 'materassi antidecubito'], ['cuscino antidecubito', 'cuscini antidecubito'],
] as const;

export function genericDeviceNames(description: string) {
    const words = clinicalWords(description).map(token => token.word).join(' ');
    return deviceNames.find(forms => forms.some(form => words === form || words.startsWith(form + ' ')));
}

function addTerm(root: TermNode, term: IndexedTerm, names: readonly string[]) {
    const key = term.code === null ? term.label : JSON.stringify([term.category, term.catalogId]);
    for (const name of names) {
        let current = root;
        const words = clinicalWords(name);
        if (!words.length) continue;
        for (const [i, token] of words.entries()) {
            const part = i === 0 ? token.word : token.continuation ?? token.word;
            let child = current.children.get(part);
            if (!child) {
                child = node();
                current.children.set(part, child);
            }
            current = child;
        }
        current.terms.set(key, term);
    }
}

export function createDiagnosisLexiconIndex(): ClinicalEntryIndex {
    const root = node();
    for (const [code, entity, label, ...aliases] of ICD11_ITALIAN_LEXICON) {
        addTerm(root, { category: 'diagnosis', code, codeSystem: 'ICD-11', catalogId: entity, label }, [label, ...aliases]);
    }
    return root;
}

function diagnosisIndex(rows: ClinicalCatalogs['diagnoses']) {
    const root = node();
    const diagnoses = new Map(rows.map(row => [row.code, row]));
    for (const [code, entity, label, ...aliases] of ICD11_ITALIAN_LEXICON) {
        const row = diagnoses.get(code);
        if (!row || !isWhoCanonicalMmsUri(row.uri, code)
            || !row.uri.endsWith(`/${ICD11_ITALIAN_LEXICON_RELEASE}/mms/${entity}`)) continue;
        addTerm(root, { category: 'diagnosis', code: row.code, codeSystem: 'ICD-11', catalogId: row.uri, label }, [label, ...aliases]);
    }

    return root;
}

function overlay(base: ClinicalEntryIndex, additions: TermNode): ClinicalEntryIndex {
    const children = new Map(base.children);
    for (const [key, branch] of additions.children) {
        const previous = children.get(key);
        children.set(key, previous ? overlay(previous, branch) : branch);
    }
    return { children, terms: new Map([...additions.terms, ...base.terms]) };
}

export function withClinicalDiagnoses(index: ClinicalEntryIndex, rows: ClinicalCatalogs['diagnoses']) {
    return overlay(index, diagnosisIndex(rows));
}

export function createClinicalEntryIndex(catalogs: ClinicalCatalogs): ClinicalEntryIndex {
    const root = diagnosisIndex(catalogs.diagnoses);
    const add = (term: IndexedTerm, names: readonly string[]) => addTerm(root, term, names);

    for (const row of catalogs.drugs) {
        const principle = row.activePrinciple || row.name;
        const salt = /^([\p{L}]+) (?:cloridrato|bromuro(?: monoidrato)?)$/iu.exec(row.activePrinciple ?? '');
        const label = salt?.[1] ?? principle;
        const code = row.atc || row.aic;
        const codeSystem = row.atc ? 'ATC' : 'AIC';
        const catalogId = JSON.stringify([codeSystem, code, label.toLowerCase()]);
        const names = label === principle ? [row.name, principle] : [row.name, principle, label];
        add({ category: 'drug', code, codeSystem, catalogId, label }, names);
    }

    for (const row of catalogs.prosthetics) {
        const generic = genericDeviceNames(row.description);
        add({ category: 'prosthetic', code: row.code, codeSystem: row.codeSystem, catalogId: row.id, label: row.description },
            [row.description, ...(generic ?? [])]);
    }

    for (const { code, description } of catalogs.exemptions) {
        const names = [`esenzione ${code}`, `esenzione per ${description}`, `esenzione ${description}`];
        if (/^[A-Z]+\d+$/iu.test(code)) names.push(code);
        add({ category: 'exemption', code, codeSystem: 'esenzioni', catalogId: code, label: description }, names);
    }

    for (const { id, title } of catalogs.scales) {
        add({ category: 'scale', code: id, codeSystem: 'MediFlow', catalogId: id, label: title },
            [id, title, ...(scaleAliases[id] ?? [])]);
    }
    for (const label of ['Barthel', 'Braden', 'Norton']) {
        const installed = catalogs.scales.filter(scale => clinicalWords(scale.title).some(token => token.word === label.toLowerCase())
            || scale.id.toLowerCase() === label.toLowerCase());
        const names = [label, `scala di ${label}`, `indice di ${label}`];
        if (!installed.length) add({ category: 'scale', code: null, label }, names);
        for (const { id, title } of installed) {
            add({ category: 'scale', code: id, codeSystem: 'MediFlow', catalogId: id, label: title }, names);
        }
    }

    return root;
}

export type ClinicalEntryIndex = {
    readonly children: ReadonlyMap<string, ClinicalEntryIndex>;
    readonly terms: ReadonlyMap<string, IndexedTerm>;
};
