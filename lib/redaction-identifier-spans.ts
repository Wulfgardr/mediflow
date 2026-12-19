import type { RedactionEntityType } from './redaction-contracts';
import { isValidItalianTaxCode } from './patient-identity';

type IdentifierSpan = Readonly<{ start: number; end: number; text: string; type: RedactionEntityType; confidence: number }>;
export type TaxCodeCandidateSpan = Readonly<{ start: number; end: number; compact: string }>;
export type NormalizedScanView = Readonly<{
    text: string;
    mapSpan(start: number, end: number): Readonly<{ start: number; end: number }>;
}>;

const FORMAT_CHAR = /\p{Cf}/u;
const SCAN_NORM_TRIGGER = /[\p{Cf}\u0370-\u04FF]/u;
const CONFUSABLES: Readonly<Record<string, string>> = {
    А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', У: 'Y',
    а: 'a', в: 'b', с: 'c', е: 'e', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p', ѕ: 's', т: 't', х: 'x', у: 'y',
    Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
    α: 'a', ο: 'o', ρ: 'p',
};

export function normalizeForIdentifierScan(input: string): NormalizedScanView {
    if (!SCAN_NORM_TRIGGER.test(input) && input.normalize('NFKC') === input) {
        return { text: input, mapSpan: (start, end) => ({ start, end }) };
    }
    let text = '';
    const starts: number[] = [];
    const ends: number[] = [];
    let index = 0;
    for (const raw of input) {
        const nextIndex = index + raw.length;
        const folded = raw.replace(FORMAT_CHAR, '').normalize('NFKC');
        for (const ch of folded) {
            const mapped = CONFUSABLES[ch] ?? ch;
            text += mapped;
            for (let k = 0; k < mapped.length; k += 1) {
                starts.push(index);
                ends.push(nextIndex);
            }
        }
        index = nextIndex;
    }
    return {
        text,
        mapSpan(start: number, end: number) {
            return { start: starts[start] ?? 0, end: ends[end - 1] ?? input.length };
        },
    };
}

const separator = '[ \\t\\r\\n._\\-\\p{Cf}]{0,2}';
const letter = '[A-Z]', digit = '[0-9LMNPQRSTUVOI]';
const decodedDigits: Readonly<Record<string, string>> = { L: '0', M: '1', N: '2', P: '3', Q: '4', R: '5', S: '6', T: '7', U: '8', V: '9', O: '0', I: '1' };
const taxCode = new RegExp(`(?<![\\p{L}\\p{N}])${[
    ...Array(6).fill(letter), ...Array(2).fill(digit), '[ABCDEHLMPRST]', ...Array(2).fill(digit),
    letter, ...Array(3).fill(digit), letter,
].join(separator)}(?![\\p{L}\\p{N}])`, 'giu');
const atom = '[\\p{L}\\p{N}]+';
const localPart = `${atom}(?:\\s+(?:punto|trattino(?:\\s+basso)?)\\s+${atom})*`;
const spokenEmail = new RegExp(`(?<![\\p{L}\\p{N}])${localPart}\\s+chiocciola\\s+(?:${atom}\\s+punto\\s+){1,8}${atom}(?![\\p{L}\\p{N}])`, 'giu');
const spokenDigit = '(?:zero|uno|due|tre|quattro|cinque|sei|sette|otto|nove)';
const spokenPhone = new RegExp(`(?<!\\p{L})(?:(?:più|piu)\\s+(?:trentanove|tre\\s+nove)\\s+)?(?:${spokenDigit}[\\s,.-]+){6,31}${spokenDigit}(?!\\p{L})`, 'giu');
const unitAfter = /^\s*(?:mmhg|mg|mcg|µg|μg|g|kg|ml|dl|mmol|ui|bpm|%)(?!\p{L})/iu;
const phoneContext = /\b(?:telefono|telefonico|cellulare|recapito|chiamare|contatto)\b[^.;\r\n]{0,40}$/iu;
export const documentFileName = /(?<![^\s"'<>()[\]{};,:])[^\s"'<>()[\]{};,:]+\.(?:pdf|docx?|xlsx?|csv|jpe?g|png|tiff?|dcm|xml|json|txt|rtf|od[tpfgsm])\b/giu;
const placeCue = '(?:(?:trasferit[oa]|trasferisc(?:e|ono|o))\\s+(?:da|a|in)\\s+|(?:domiciliat[oaie]|resident[ei]|risied(?:e|ono)|abit(?:a|ano)|viv(?:e|ono))\\s+(?:a\\s+|nel\\s+comune\\s+di\\s+|in\\s+(?=(?:via|viale|piazza|corso|comune|città)\\b))|(?:luogo(?:\\s+di\\s+nascita)?|indirizzo|residenza|domicilio|comune(?:\\s+di\\s+nascita)?)\\s*:\\s*)';
const clinicalStatement = '(?:e|ed|ma)\\s+(?:(?:non|poi)\\s+)?(?:assum\\p{L}*|esegu\\p{L}*|riferisc\\p{L}*|prosegu\\p{L}*|continua|prende|presenta|gestisce|segue|necessita|lamenta|nega)\\b';
const careDepartment = /^(?:\p{L}+(?:logia|iatria)|medicina\b|chirurgia\b|ortopedia\b|terapia intensiva\b|pronto soccorso\b)/iu;
const nonPlaceNoun = /^(?:casa|domicilio|letto|solo|sola|famiglia|moglie|marito|figli[oa]?)$/iu;
const place = new RegExp(`\\b${placeCue}([^\\r\\n;,.]+?)(?=\\s+(?:(?:con|per|dove|mentre)\\b|${clinicalStatement})|[,;.\\r\\n]|$)`, 'giu');
const namedWord = String.raw`\p{Lu}[\p{L}\p{M}'’-]*`;
const namedValue = String.raw`${namedWord}(?:[ \t]+(?:(?:di|de|del|della|dei|degli|da)[ \t]+)?${namedWord})*`;
const namedEntityCues = [
    ['person', /(?:[Ff]irma(?:to da|ta da)?|[Dd]ott(?:or(?:essa)?|\.ssa|\.)|[Ss]ignor(?:a|e)?|[Ss]ig\.(?:ra)?)/u],
    ['organization', /(?:[Oo]spedale|Clinica|[Pp]resso (?:la )?clinica|[Pp]residio [Oo]spedaliero|[Pp]oliambulatorio)/u],
    ['address', /(?:[Vv]ia|[Vv]iale|[Pp]iazza|[Ll]argo|[Cc]orso)/u],
] as const;
const explicitNames = namedEntityCues.map(([type, cue]) => ({
    type, pattern: new RegExp(String.raw`(?<!\p{L})${cue.source}[: \t]+(${namedValue}${type === 'address' ? String.raw`[, \t]+\d{1,4}(?:\/[\p{L}\d]+)?` : ''})(?![\p{L}\p{M}])`, 'gu'),
}));
const placeLabel = /^(?:luogo(?: di nascita)?|comune(?: di nascita)?|indirizzo|residenza|domicilio|provenienza|birthplace|birth place|address|residence)$/iu;

/**
 * Codici fiscali scritti anche con spazi, a capo, punti o trattini e con le confusioni OCR O/0 e I/1.
 * Un candidato con checksum errato resta tale solo se contiene almeno due cifre reali e un giorno plausibile.
 */
export function taxCodeCandidateSpans(text: string, view: NormalizedScanView = normalizeForIdentifierScan(text)): readonly TaxCodeCandidateSpan[] {
    const spans: TaxCodeCandidateSpan[] = [];
    for (const match of view.text.matchAll(taxCode)) {
        const compact = match[0].replace(/[ \t\r\n._\-\p{Cf}]/gu, '').toUpperCase();
        if ((compact.match(/[0-9]/gu) ?? []).length < 2 && !isValidItalianTaxCode(compact)) continue;
        const decodedDay = compact.slice(9, 11).replace(/[LMNPQRSTUVOI]/gu, c => decodedDigits[c] ?? c);
        const day = Number(decodedDay);
        if (!((day >= 1 && day <= 31) || (day >= 41 && day <= 71)) || /\.\s/u.test(match[0])) continue;
        const mapped = view.mapSpan(match.index, match.index + match[0].length);
        spans.push({ start: mapped.start, end: mapped.end, compact });
    }
    return spans;
}

/** Local source-text rules shared by pseudonymization and clinical-card refusal.
 * No dictionary of people or places, and no model/egress authority. */
export function localIdentifierSpans(text: string, view: NormalizedScanView = normalizeForIdentifierScan(text)): readonly IdentifierSpan[] {
    const scanText = view.text;
    const spans: IdentifierSpan[] = [];
    const addRaw = (start: number, end: number, type: RedactionEntityType) => {
        if (start < end) spans.push({ start, end, text: text.slice(start, end), type, confidence: 1 });
    };
    const addMapped = (start: number, end: number, type: RedactionEntityType) => {
        const mapped = view.mapSpan(start, end);
        addRaw(mapped.start, mapped.end, type);
    };
    for (const { type, pattern } of explicitNames) {
        for (const match of scanText.matchAll(pattern)) {
            const [, captured = ''] = match;
            const end = match.index + match[0].length;
            addMapped(type === 'person' ? end - captured.length : match.index, end, type);
        }
    }
    for (const { start, end } of taxCodeCandidateSpans(text, view)) addRaw(start, end, 'tax_id');
    for (const match of scanText.matchAll(spokenEmail)) addMapped(match.index, match.index + match[0].length, 'email');
    for (const match of scanText.matchAll(spokenPhone)) {
        if (phoneContext.test(scanText.slice(Math.max(0, match.index - 80), match.index))
            && !unitAfter.test(scanText.slice(match.index + match[0].length))) addMapped(match.index, match.index + match[0].length, 'phone');
    }
    for (const match of scanText.matchAll(documentFileName)) addMapped(match.index, match.index + match[0].length, 'identifier');
    for (const match of scanText.matchAll(place)) {
        const [, captured = ''] = match;
        const value = captured.trimEnd();
        if (!value || nonPlaceNoun.test(value) || (/^trasfer/iu.test(match[0]) && careDepartment.test(value))) continue;
        const start = match.index + match[0].lastIndexOf(captured);
        addMapped(start, start + value.length, 'address');
    }
    for (const match of scanText.matchAll(/("(?:[^"\\]|\\.)*")\s*:\s*("(?:[^"\\]|\\.)*")/gu)) {
        const [, keyJson = '', valueJson = ''] = match;
        let value: string;
        try { JSON.parse(keyJson); value = JSON.parse(valueJson); } catch { continue; }
        if (placeLabel.test(value.trim())) addMapped(match.index + 1, match.index + keyJson.length - 1, 'address');
    }
    return spans;
}
