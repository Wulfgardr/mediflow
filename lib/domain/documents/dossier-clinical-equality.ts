/**
 * Uguaglianza clinica per il dossier (ADR 0175). Non è uguaglianza lessicale:
 * segno, qualificatori (<, >, ≤, ≥), unità, date e dosi restano significativi.
 * Nel dubbio due valori sono diversi: un falso conflitto chiede una decisione,
 * una falsa equivalenza la sottrae al medico.
 */

export interface ClinicalQuantity { qualifier: '<' | '<=' | '>' | '>=' | '='; value: number }

const QUANTITY = /^(<=|>=|≤|≥|<|>|=)?\s*([+-]?)(\d+(?:[.,]\d+)?)$/u;

/** Numero clinico con qualificatore. Virgola o punto decimale, mai separatori delle migliaia. */
export function parseClinicalQuantity(raw: string | undefined | null): ClinicalQuantity | null {
    const text = (raw ?? '').trim().replace(/\s+/gu, ' ');
    const match = QUANTITY.exec(text);
    if (!match) return null;
    const qualifier = match[1] === '≤' ? '<=' : match[1] === '≥' ? '>=' : (match[1] as ClinicalQuantity['qualifier'] | undefined) ?? '=';
    const value = Number(`${match[2]}${match[3].replace(',', '.')}`);
    return Number.isFinite(value) ? { qualifier, value } : null;
}

export const DOSE_AMOUNT = String.raw`[1-9]\d{0,2}(?:[.\s]\d{3})+(?:,\d+)?|\d+(?:[.,]\d+)?`;
export const withoutThousands = (amount: string) => amount.replace(/(?<=^[1-9][\d.\s]*)[.\s](?=\d{3}(?!\d))/gu, '');
const GRAMS = new RegExp(String.raw`(?<![\d.,])(${DOSE_AMOUNT})\s*(?:gr?|gramm[oi])(?![\p{L}\d])`, 'giu');
export const hasUnusualGrams = (dose: string) => [...dose.matchAll(GRAMS)].some(([, amount = '']) =>
    Number(parseClinicalQuantity(withoutThousands(amount))?.value) > 100);

const collapse = (value: string | undefined | null) => (value ?? '').normalize('NFC').replace(/\s+/gu, ' ').trim();

/** Testo clinico: spazi e maiuscole non contano, punteggiatura e segni sì. */
export function sameClinicalText(left: string | undefined | null, right: string | undefined | null): boolean {
    return collapse(left).toLocaleLowerCase('it-IT') === collapse(right).toLocaleLowerCase('it-IT');
}

export function sameClinicalValue(left: string | number | undefined | null, right: string | number | undefined | null): boolean {
    const x = String(left ?? '');
    const y = String(right ?? '');
    const a = parseClinicalQuantity(x);
    const b = parseClinicalQuantity(y);
    if (a && b) return a.qualifier === b.qualifier && a.value === b.value;
    return !a && !b && sameClinicalText(x, y);
}

/** Unità: UCUM distingue maiuscole (mg/dL, mmol/L). Assente da un solo lato = diversa. */
export function sameUnit(left: string | undefined | null, right: string | undefined | null): boolean {
    return collapse(left) === collapse(right);
}

export function clinicalDay(value: unknown): string {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString().slice(0, 10) : '';
    const text = typeof value === 'string' ? value.trim() : '';
    return /^\d{4}-\d{2}-\d{2}/u.test(text) ? text.slice(0, 10) : '';
}

export function sameDay(left: unknown, right: unknown): boolean { return clinicalDay(left) === clinicalDay(right); }

/** Posologia: «5mg» e «5 mg» coincidono, «5 mg» e «10 mg» no; ogni altra parola resta. */
export function normalizeDosage(value: string | undefined | null): string {
    return collapse(value).toLocaleLowerCase('it-IT')
        .replace(/(?<![\d.,])[1-9]\d{0,2}(?:\.\d{3})+(?!\d|\.\d)/gu, withoutThousands).replace(/(\d),(\d)/gu, '$1.$2')
        .replace(/(\d)\s+(?=[a-zµμ%])/gu, '$1').replace(/(?<=\d)[µμ]g(?![\p{L}\d])/gu, 'mcg')
        .replace(/\s*\/\s*/gu, '/');
}

export function sameDosage(left: string | undefined | null, right: string | undefined | null): boolean {
    return normalizeDosage(left) === normalizeDosage(right);
}

/** Nome di farmaco o prestazione per riconoscere lo stesso soggetto, non per dire che il contenuto coincide. */
export function identityName(value: string | undefined | null): string {
    return collapse(value).toLocaleLowerCase('it-IT').normalize('NFKD').replace(/[̀-ͯ]/gu, '').replace(/[^\p{L}\p{N}]+/gu, ' ').trim();
}

export function sameOptional(left: unknown, right: unknown): boolean {
    return collapse(String(left ?? '')) === collapse(String(right ?? ''));
}

type Drug = { drugName?: string | null | undefined; activePrinciple?: string | null | undefined };
export function sameDrug(left: Drug, right: Drug): boolean {
    return identityName(left.drugName) === identityName(right.drugName)
        || identityName(left.activePrinciple || left.drugName) === identityName(right.activePrinciple || right.drugName);
}

const bareName = (name?: string | null) => name?.replace(/\s+\d[\d.,/+\s]*(?:(?:mg|mcg|g|ml|ui|u|[µμ]g)\b.*|%.*)?$/iu, '');
export const sameMedicine = (first: Drug, second: Drug) => sameDrug(first, second)
    || sameDrug({ ...first, drugName: bareName(first.drugName) }, { ...second, drugName: bareName(second.drugName) });
const plainName = (name?: string | null) => bareName(name)?.replace(/\s+(?:da|cpr?|cps|compress[ea]|capsul[ea]|fial[ae]|bustin[ae]|gocce|cerott[oi]|\d+(?:[.,]\d+)?\s*(?:(?:micro|milli)?gramm[oi]|millilitr[oi]))\b.*/iu, '');
const presentation = (drug: Drug) => ({ drugName: plainName(drug.drugName), activePrinciple: plainName(drug.activePrinciple) });
export const samePresentation = (a: Drug, b: Drug) => sameDrug(presentation(a), presentation(b));
export const relatedMedicine = (a: Drug, b: Drug) => sameMedicine(a, b) || samePresentation(a, b);
