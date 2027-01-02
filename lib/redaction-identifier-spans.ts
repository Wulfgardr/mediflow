import type { RedactionEntityType } from './redaction-contracts';
import { isValidItalianTaxCode } from './patient-identity';

type IdentifierSpan = Readonly<{ start: number; end: number; text: string; type: RedactionEntityType; confidence: number }>;
export type TaxCodeCandidateSpan = Readonly<{ start: number; end: number; compact: string }>;
export type NormalizedScanView = Readonly<{ text: string; mapSpan(start: number, end: number): Readonly<{ start: number; end: number }> }>;

const FORMAT_CHAR = /\p{Cf}/u;
const SCAN_NORM_TRIGGER = /[\p{Cf}\u0370-\u04FFıİſłŁ]/u;
const CONFUSABLES: Readonly<Record<string, string>> = {
    А: 'A', В: 'B', С: 'C', Е: 'E', Н: 'H', І: 'I', Ј: 'J', К: 'K', М: 'M', О: 'O', Р: 'P', Ѕ: 'S', Т: 'T', Х: 'X', У: 'Y',
    а: 'a', в: 'b', с: 'c', е: 'e', н: 'h', і: 'i', ј: 'j', к: 'k', м: 'm', о: 'o', р: 'p', ѕ: 's', т: 't', х: 'x', у: 'y',
    Α: 'A', Β: 'B', Ε: 'E', Ζ: 'Z', Η: 'H', Ι: 'I', Κ: 'K', Μ: 'M', Ν: 'N', Ο: 'O', Ρ: 'P', Τ: 'T', Υ: 'Y', Χ: 'X',
    α: 'a', ο: 'o', ρ: 'p', ı: 'i', İ: 'I', ſ: 's', ł: 'l', Ł: 'L',
};

export function normalizeForIdentifierScan(input: string): NormalizedScanView {
    if (!SCAN_NORM_TRIGGER.test(input) && input.normalize('NFKC') === input) {
        return { text: input, mapSpan: (start, end) => ({ start, end }) };
    }
    let text = '', index = 0;
    const origins: Readonly<{ start: number; end: number }>[] = [];
    for (const raw of input) {
        const origin = { start: index, end: index + raw.length };
        const folded = Array.from(raw.replace(FORMAT_CHAR, '').normalize('NFKC'), ch => CONFUSABLES[ch] ?? ch).join('');
        text += folded;
        origins.push(...Array.from({ length: folded.length }, () => origin));
        index = origin.end;
    }
    return { text, mapSpan: (start, end) => ({ start: origins[start]?.start ?? 0, end: origins[end - 1]?.end ?? input.length }) };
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
const phoneContext = /\b(?:telefono|telefonico|cellulare|recapito|chiam(?:are|o)|numero(?!\s+(?:di\s+)?(?:scariche|episodi|evacuazioni|attacchi|accessi|risvegli|dosi|compresse|gocce|cicli|sedute)\b)|contatto)\b[^.;\r\n]{0,40}$/iu;
const fileExtension = '\\.(?:pdf|docx?|xlsx?|csv|jpe?g|png|tiff?|dcm|xml|json|txt|rtf|od[tpfgsm]|hei[cf]|webp|bmp|gif|mp[34]|m4a|wav|ogg|opus|aac|mov|p7m|eml|msg)';
export const documentFileName = new RegExp(String.raw`(?<![^\s"'<>()[\]{};,:])[^\s"'<>()[\]{};,:]+${fileExtension}\b`, 'giu');
const placeCue = '(?:(?:trasferit[oa]|trasferisc(?:e|ono|o))\\s+(?:da|a|in)\\s+|(?:domiciliat[oaie]|resident[ei]|risied(?:e|ono)|abit(?:a|ano)|viv(?:e|ono))\\s+(?:a\\s+|nel\\s+comune\\s+di\\s+|in\\s+(?=(?:via|viale|piazza|corso|comune|città)\\b))|(?:luogo(?:\\s+di\\s+nascita)?|indirizzo|residenza|domicilio|comune(?:\\s+di\\s+nascita)?)\\s*:\\s*)';
const clinicalStatement = '(?:e|ed|ma)\\s+(?:(?:non|poi)\\s+)?(?:assum\\p{L}*|esegu\\p{L}*|riferisc\\p{L}*|prosegu\\p{L}*|continua|prende|presenta|gestisce|segue|necessita|lamenta|nega)\\b';
const careDepartment = /^(?:\p{L}+(?:logia|iatria)|medicina\b|chirurgia\b|ortopedia\b|terapia intensiva\b|pronto soccorso\b)/iu;
const nonPlaceWord = String.raw`(?!(?:a|ad|in|nel|nella|presso|via|viale|piazza|corso|largo)\b)\p{Ll}+`;
const nonPlaceNoun = new RegExp(String.raw`^(?:[Cc]asa|CASA|[Dd]omicilio|DOMICILIO|[Ll]etto|LETTO|[Ss]ol[oa]|[Ff]amiglia|[Mm]oglie|[Mm]arito|[Ff]igli[oa]?)(?:\s+(?:in\s+(?:(?:piena|completa|parziale|totale|discreta|buona)\s+)?autonomia|da\s+sol[oa]|propri[oa]|sua|suo|(?:con|senza)(?:\s+${nonPlaceWord}){1,3}|(?:del|della|dei|delle|di)\s+(?:figli[oae]?|genitori|madre|padre|sorella|fratello|famiglia))){0,2}(?:\s+(?:e|ed|ma)(?:\s+${nonPlaceWord}){1,3})?$`, 'u');
const place = new RegExp(`\\b${placeCue}([^\\r\\n;,.]+?)(?=\\s+(?:(?:con|per|dove|mentre)\\b|${clinicalStatement})|[,;.\\r\\n]|$)`, 'giu');
const namedWord = String.raw`\p{Lu}[\p{L}\p{M}'’-]*`;
const namedValue = String.raw`${namedWord}(?:[ \t]+(?:(?:di|de|del|della|dei|degli|da)[ \t]+)?${namedWord})*`;
const named = String.raw`(?!(?:Dott|Dr|Sig|Prof)\b)${namedValue}(?![\p{L}\p{M}])`;
const near = String.raw`(?:[ \t]{1,2}|\r?\n[ \t]?)`;
const street = String.raw`(?:[Vv]ia(?:le)?|[Pp]iazza|[Ll]argo|[Cc]orso)(?<!\b(?:[Pp]er\s{1,3}via(?=[\s:]{1,4}(?:[Oo]ral[ei]|[Ee]ndovenos[ae]|[Ii]ntramuscolar[ei]|[Ss]ottocutane[ae]|[Ii]nalatori[ae]|[Tt]opic[ae]|[Rr]ettal[ei]|[Ss]ublingual[ei]|[Tt]ransdermic[ae]|[Ee]nteral[ei]|[Pp]arenteral[ei]|[Nn]asal[ei]|[Oo]cular[ei]|[Aa]uricular[ei]|[Vv]aginal[ei]|[Cc]utane[ae]|EV|IM|SC)(?!\p{L}))|(?:[Tt]erapi[ae]|[Tt]rattament[oi]|[Cc]ur[ae]|[Ff]armac[oi]|[Aa]ntibiotic[oi])\s{1,3}in\s{1,3}corso))`;
const civic = String.raw`${namedValue}[, \t]+\d{1,4}(?:\/[\p{L}\d]+)?(?![\p{L}\p{M}\d]|[.,]\d{1,3}\s*(?:mg|mcg|µg|μg|g|ml|UI|%)(?!\p{L})|\s*(?:mg|mcg|µg|μg|UI|%)(?!\p{L}))`;
const careHead = String.raw`(?:\p{L}+(?:logia|iatria)|[Mm]edicina|[Cc]hirurgia|[Oo]rtopedia|[Tt]erapia|[Pp]ronto|[Rr]eparto|[Aa]mbula\p{L}+|[Oo]spedale|[Mm]alattia|[Mm]orbo|[Ss]indrome|[Pp]aralisi|[Ff]enomeno|[Dd]iabete|${['Esame', 'Esami', 'Diagnosi', 'Terapia', 'Anamnesi', 'Conclusione', 'Conclusioni', 'Referto', 'Controllo', 'Valutazione', 'Prognosi'].flatMap(head => [head, head.toUpperCase()]).join('|')})\b`;
const nickname = String.raw`(?!${careHead}|[\p{L}\d'’ -]{0,40}(?:disease|syndrome|diabetes)\b)(?:(?:[Ii]l|[Ll][oa])\s+)?\p{Lu}\p{Ll}[\p{L}'’-]*(?:[ \t]\p{Lu}\p{Ll}[\p{L}'’-]*)?`;
const documentNumber = String.raw`\s*(?:(?:n|no|nr|num|numero)\b[.°]?)?\s*:?\s*`;
const ibanLengths: Readonly<Record<number, string>> = {
    15: 'NO', 16: 'BE', 18: 'DK|FI|NL', 19: 'SI', 20: 'AT|EE|LT|LU', 21: 'CH|HR|LI|LV', 22: 'BG|DE|GB|IE|VA',
    24: 'CZ|ES|RO|SE|SK', 25: 'PT', 27: 'FR|GR|IT|MC|SM', 28: 'CY|HU|PL', 31: 'MT',
};
const iban = Object.entries(ibanLengths).map(([length, countries]) => String.raw`(?:${countries})\d{2}(?:[\s-]?[A-Z0-9]){${Number(length) - 4}}`).join('|');
function hasIbanChecksum(value: string): boolean {
    const compact = value.replace(/[\s-]/gu, '').toUpperCase();
    return BigInt(`${compact.slice(4)}${compact.slice(0, 4)}`.replace(/[A-Z]/gu, letter => String(letter.charCodeAt(0) - 55))) % BigInt(97) === BigInt(1);
}
const pathWord = String.raw`(?:\p{L}|(?:19|20)\d{2}|\d{2}-)[^\s"'<>;,./\\]*`;
type SourceRule = readonly [type: RedactionEntityType, pattern: RegExp, accepts?: (value: string, before: string, after: string) => boolean];
const sourceRules: readonly SourceRule[] = [
    ['person', new RegExp(String.raw`(?<!\p{L})(?:[Ff]irma(?:to da|ta da)?|[Ss]ignor[ae]?)[: \t]+(?<value>${named})`, 'gu')],
    ['person', new RegExp(String.raw`(?<!\p{L})(?:[Ff]irmat[oa] da|[Dd]ott(?:or(?:essa)?|\.ssa|\.)|[Ss]ignor|[Ss]ig\.(?:ra)?|[Dd]r\.(?:ssa)?|Dr|[Pp]rof\.(?:ssa)?|Mrs?\.?|Ms\.)(?:[: \t]+|[: \t]?\r?\n[ \t]*(?!${careHead}))(?<value>${named})`, 'gu')],
    ['organization', new RegExp(String.raw`(?<!\p{L})(?:[Oo]spedale|Clinica|[Pp]resso (?:la )?clinica|[Pp]residio [Oo]spedaliero|[Pp]oliambulatorio)[: \t]+${namedValue}(?![\p{L}\p{M}])`, 'gu')],
    ['address', new RegExp(String.raw`(?<!\p{L})${street}(?:[ \t]+${civic}|(?<!\b[Ii]n\s{1,3}corso)(?:[ \t]*:[: \t]*${civic}|[: \t]?\r?\n[ \t]*${civic}(?!\s*(?:g|ml)(?!\p{L}))))`, 'gu')],
    ['address', new RegExp(String.raw`(?<!\p{L})(?:[Nn]at[oaie]\s+a|[Pp]rovenient[ei]\s+da|[Bb]orn\s+in|[Rr]esident\s+in)${near}(?!${careHead})(?<value>${namedValue})`, 'gu')],
    ['email', spokenEmail],
    ['phone', spokenPhone, (_value, before, after) => phoneContext.test(before) && !unitAfter.test(after)],
    ['identifier', documentFileName],
    ['identifier', new RegExp(String.raw`(?<=["“«])(?:\/(?:Users|home|Volumes)\/|[A-Z]:\\Users\\|(?:\/|[A-Z]:\\)[^"“”«»\r\n/\\]+[/\\](?=[^"“”«»\r\n]*${fileExtension}["”»]))[^"“”«»\r\n]+(?=["”»])`, 'giu')],
    ['identifier', new RegExp(String.raw`(?<![\p{L}\p{N}])(?:\/(?:Users|home|Volumes)\/|[A-Z]:\\Users\\)(?:[^\s"'<>;,]|(?<!${fileExtension}) (?=(?!e\/o\b)${pathWord}(?: ${pathWord}){0,3}(?:[/\\]|${fileExtension}\b)))+(?<![.:)\]])`, 'giu')],
    ['identifier', new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${iban})(?![\p{L}\p{N}])`, 'giu'), hasIbanChecksum],
    ['identifier', new RegExp(String.raw`\bpatente(?:\s+di\s+guida)?(?:\s+[A-E]E?)?${documentNumber}(?<value>(?:[A-Z]{2}\d{7}|U1[A-Z0-9]{7})[A-Z])\b`, 'giu')],
    ['identifier', new RegExp(String.raw`(?<!\p{L})(?:carta\s+d(?:i\s+|['’]?\s*)identit(?:à|a['’]?)(?:\s+elettronica)?|CIE|passaporto|passport)${documentNumber}(?<value>[A-Z]{2}\s?(?:\d{5}\s?[A-Z]{2}|\d{7}))\b`, 'giu')],
    ['identifier', new RegExp(String.raw`(?<!\p{L})(?:[Tt]arga(?:t[oa])?|TARGA|[Aa]utovettura|[Vv]eicolo|[Pp]ermesso\s+sosta)\b[^.;\r\n]{0,36}?\b(?<value>[A-Z]{2}\s?\d{3}\s?[A-Z]{2}|[a-z]{2}\d{3}[a-z]{2})\b`, 'gu')],
    ['person', new RegExp(String.raw`(?<!\p{L}|\b[Hh](?:o|a|ai|anno)\s|\b(?:[Ff]armaco|[Mm]edicinale|[Mm]olecola|[Tt]erapia|[Pp]rincipio\s+attivo|[Ee]same|[Tt]est|[Mm]anovra|[Ss]egno|[Ss]indrome|[Mm]alattia|[Tt]ecnica|[Pp]rocedura|[Ss]cala|[Ii]ndice)(?:\s+che)?\s{1,3})(?:[Dd]ett[oa]|[Ss]oprannominat[oa]|[Cc]onosciut[oa](?:\s+in\s+\p{L}+)?\s+come|[Cc]hiamano|(?:[Ss]i|[Mm]i)\s+chiam[ao]|[Aa]lias|aka|[Kk]nown\s+as)${near}["'“”«»]?(?<value>${nickname})(?!\p{L})`, 'gu')],
    ['date', /(?<!\p{L}|\b(?:BMI|NYHA|Killip|CCS|ASA|EHRA|CEAP|rischio|obesit[àa])(?:\s+(?:di|in))?[\s:,]{1,3})classe\s+(?:19\d{2}|20\d{2}|['’]?\d{2})(?![\p{L}\p{N}]|\s*[-–/]\s*\d)/giu],
    ['date', /(?<![\p{L}\p{N}.,]|\b(?:sopravvivenza|aspettativa|mortalit[àa])(?:\s+\p{L}{1,12}){0,2}\s+a\s{1,3})(?:(?:9\d|1[0-2]\d)(?:\s+anni|[- ]?enne|[- ]years?[- ]old)|novant\p{L}*(?:\s+anni|enne)|(?:ultra)?centenari[oa]|nonagenari[oa]|aged?\s+(?:9\d|1[0-2]\d))(?![\p{L}\p{N}])/giu],
    ['date', /(?<=(?<!\p{L})(?:del|il|dal|al|data|visita|controllo|on)\s)(?:0[1-9]|[12]\d|3[01])([/.-])(?:0[1-9]|1[0-2])\1\d{2}(?![\p{L}\p{N}]|[/.-]\d)/giu, (_value, _before, after) => !unitAfter.test(after)],
    ['other', /(?<!\p{L})(?:unic[oa]\s+[\p{L}-]+\s+del\s+(?:comune|paese|borgo)|(?:attuale|ex)\s+(?:sindac[oa]|parroco)\s+del\s+(?:paese|comune))(?!\p{L})/giu],
];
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
        const day = Number(compact.slice(9, 11).replace(/[LMNPQRSTUVOI]/gu, c => decodedDigits[c] ?? c));
        if (!((day >= 1 && day <= 31) || (day >= 41 && day <= 71)) || /\.\s/u.test(match[0])) continue;
        spans.push({ ...view.mapSpan(match.index, match.index + match[0].length), compact });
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
    for (const [type, pattern, accepts] of sourceRules) {
        for (const match of scanText.matchAll(pattern)) {
            const end = match.index + match[0].length;
            if (accepts && !accepts(match[0], scanText.slice(Math.max(0, match.index - 80), match.index), scanText.slice(end))) continue;
            addMapped(end - (match.groups?.value ?? match[0]).length, end, type);
        }
    }
    for (const { start, end } of taxCodeCandidateSpans(text, view)) addRaw(start, end, 'tax_id');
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
