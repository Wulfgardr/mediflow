import { foldPatientName, formatPatientNamePart, isValidItalianTaxCode, taxCodeNamePart } from '../../patient-identity';
import { ANY_RELATIVE } from './clinical-context-lexicon';

export interface DossierIdentityProposal { field: 'taxCode' | 'firstName' | 'lastName' | 'birthDate'; value: string; excerpt: string }

const LABEL_WORD = String.raw`(?:Nome|Cognome|Data|Codice|Nato|Nata|CF|Sesso|Indirizzo|Residenza)\b`;
const NAME_TOKEN = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+(?:\s+(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+){0,2}`;
const SURNAME = new RegExp(String.raw`\b[Cc]ognome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome\s*[:.]\s*(${NAME_TOKEN})`, 'u');
const MONTHS = ['gennaio', 'febbraio', 'marzo', 'aprile', 'maggio', 'giugno', 'luglio', 'agosto', 'settembre', 'ottobre', 'novembre', 'dicembre'];
function birthReader(article: string) {
    const cue = String.raw`\b(?:nat[oa]\s+${article}|data\s+di\s+nascita\s*[:.]?)\s*(\d{1,2})`;
    const digits = new RegExp(String.raw`${cue}[/.-](\d{1,2})[/.-](\d{4})\b`, 'iu');
    const words = new RegExp(String.raw`${cue}°?\s+(${MONTHS.join('|')})\s+(?:del\s+)?(\d{4})\b`, 'iu');
    return (text: string): DossierIdentityProposal | null => {
        const numeric = digits.exec(text);
        const [excerpt, day, month, year] = numeric ?? words.exec(text) ?? [];
        if (!excerpt || !day || !month || !year) return null;
        const m = numeric ? month : String(MONTHS.indexOf(month.toLowerCase()) + 1);
        const iso = `${year}-${m.padStart(2, '0')}-${day.padStart(2, '0')}`;
        return new Date(`${iso}T00:00:00Z`).toJSON()?.startsWith(iso) ? { field: 'birthDate', value: iso, excerpt: excerpt.trim() } : null;
    };
}
const spokenBirth = birthReader("(?:il|l['’])");
export const documentBirth = birthReader('il');
const writtenBirth = birthReader(String.raw`(?:ad?\s+\p{L}[\p{L}\s'’]{1,40}?\s+)?(?:il|l['’])`);

const SPOKEN_CUE = String.raw`(?:\s*[:,]\s*|\s+(?:è|fa)\s+|\s+)`;
const SPOKEN_SURNAME = new RegExp(String.raw`\b[Cc]ognome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const SPOKEN_GIVEN = new RegExp(String.raw`(?<![Cc]og)\b[Nn]ome${SPOKEN_CUE}(${NAME_TOKEN})`, 'u');
const NAME_WORD = String.raw`(?!${LABEL_WORD})[A-ZÀ-Ý][A-Za-zÀ-ÿ'’]+`;
const SPOKEN_CALLED = new RegExp(String.raw`\b[Mm]i\s+chiamo\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const SPOKEN_REFERENT_CALLED = new RegExp(String.raw`(?<=\b(?:[Ll]a\s+(?:signora|paziente)|[Ii]l\s+(?:signore|signor|paziente))\s+)si\s+chiama\s+(${NAME_WORD})((?:\s+${NAME_WORD}){0,2})`, 'u');
const SPOKEN_INTRO = new RegExp(String.raw`^(?:[Ii]o\s+)?[Ss]ono\s+(?!Dottor(?:e|essa)?\b)(${NAME_WORD})\s+(${NAME_WORD})(?=\s*,|$)`, 'u');
const RELATIVE = new RegExp(String.raw`${ANY_RELATIVE.source}|\b(?:figli|mariti|fidanzat[oa]|genero|nuora|vicin[oa]|parent[ei])\b`, 'u');
const FIRST_PERSON = /\b(?:mi\s+chiamo|sono\s+nat[oa]|(?:il\s+)?mio\s+(?:cognome|nome)|io)\b/iu;
const SPEAKER_TURN = /(?:^|\n|\s)(Medico|Paziente):\s*/gu;
const SENTENCE_END = /[!?;]+|\.(?=\s|$)/u;

function* spokenTurns(text: string) {
    let speaker: string | undefined;
    let from = 0;
    for (const match of text.matchAll(SPEAKER_TURN)) {
        yield { speaker, body: text.slice(from, match.index) };
        speaker = match[1];
        from = match.index + match[0].length;
    }
    yield { speaker, body: text.slice(from) };
}

function patientIntroduction(sentence: string, next?: string) {
    const statement = sentence.replace(/^(?:buongiorno|buonasera|salve)[,\s]+/iu, '');
    const intro = SPOKEN_INTRO.exec(statement);
    if (!intro) return null;
    const after = statement.slice(intro[0].length).replace(/^\s*,\s*/u, '') || next || '';
    return /^sono\s+nat[oa]\b/iu.test(after) && spokenBirth(after) ? intro : null;
}

export function proposeSpokenIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const offer = (field: DossierIdentityProposal['field'], value: string, excerpt: string) => {
        proposals.push({ field, value: value.trim(), excerpt: excerpt.trim() });
    };
    for (const { speaker, body } of spokenTurns(text)) {
        const sentences = body.replace(/\s+/gu, ' ').split(SENTENCE_END).map((part) => part.trim()).filter(Boolean);
        let relativeNamed = false;
        for (const [index, sentence] of sentences.entries()) {
            if (RELATIVE.test(foldPatientName(sentence))) { relativeNamed = true; continue; }
            if (FIRST_PERSON.test(sentence) ? speaker === 'Medico' : relativeNamed) continue;
            const surname = SPOKEN_SURNAME.exec(sentence);
            if (surname?.[1]) offer('lastName', surname[1], surname[0]);
            const given = SPOKEN_GIVEN.exec(sentence);
            if (given?.[1]) offer('firstName', given[1], given[0]);
            const called = SPOKEN_CALLED.exec(sentence) ?? SPOKEN_REFERENT_CALLED.exec(sentence)
                ?? (speaker === 'Paziente' ? patientIntroduction(sentence, sentences[index + 1]) : null);
            if (called?.[1]) {
                offer('firstName', called[1], called[0]);
                if (called[2]?.trim()) offer('lastName', called[2], called[0]);
            }
            const birth = spokenBirth(sentence);
            if (birth) offer(birth.field, birth.value, birth.excerpt);
        }
    }
    return proposals;
}

export function proposeIdentityFields(text: string, patientTaxCode: string | null): DossierIdentityProposal[] {
    const proposals: DossierIdentityProposal[] = [];
    if (patientTaxCode) proposals.push({ field: 'taxCode', value: patientTaxCode, excerpt: `Codice fiscale paziente nel documento: ${patientTaxCode}` });
    const surname = SURNAME.exec(text); const given = GIVEN.exec(text); const birth = documentBirth(text);
    if (surname?.[1]) proposals.push({ field: 'lastName', value: surname[1].trim(), excerpt: surname[0].trim() });
    if (given?.[1]) proposals.push({ field: 'firstName', value: given[1].trim(), excerpt: given[0].trim() });
    if (birth) proposals.push(birth);
    return proposals;
}

export function sameIdentityValue(a: string, b: string): boolean {
    const normal = (value: string) => value.normalize('NFC').replace(/\s+/gu, ' ').trim().toLocaleUpperCase('it-IT');
    return normal(a) === normal(b);
}

export interface IdentitySource { document: string | null; text: string }
export interface IdentityPassage extends IdentitySource { relative: boolean | 'after' }
export interface SpokenName { name: string; passage: IdentityPassage }
export interface WrittenTaxCode { taxCode: string; passage: IdentityPassage }
export interface TaxCodeName { firstName: string; lastName: string; passage: IdentityPassage }
interface NameWord { text: string; start: number; end: number }

const OTHER_PERSON = new RegExp(String.raw`(?<!\bd['’ʼ])(?:${RELATIVE.source})|\b(?:accompagnat[oaei]|(?<!\bsi\s)accompagna|(?<!\b(?:di|con)\s|l['’ʼ])accompagno|assisto|curator[ei]|curatric[ei]|assistent[ei]\s+social[ei]|tutore|tutrice|amministrat(?:ore|rice)\s+di\s+sostegno)\b`, 'u');
const CHILD = /\b(?:(?:bambin|bimb|neonat)[oaie]|port(?:o|a|iamo|at[oa])\s+(?:\p{L}+\s+){1,3}gemell[oaie])\b/iu;
const BIRTH_CUE = String.raw`\b(?:nat[oa]|data\s+di\s+nascita|classe)\b`;
const BIRTH_SENTENCE = new RegExp(String.raw`^(?:(?:sono|è)\s+)?${BIRTH_CUE}`, 'iu');
const SENTENCE_START = /(?<=(?<!\b(?:sig|dott|dr|prof))[.!?]\s|\n)(?=\S)/iu;
const DIGIT_WORDS = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
const ANY_DIGIT = `(?:\\d|${DIGIT_WORDS.join('|')})`;
const spaced = (...parts: string[]) => parts.join('[\\s.,-]*');
const writtenCode = (taxCode: string) => spaced(...Array.from(taxCode, part => part.replace(/\d/u, digit => `(?:${digit}|${DIGIT_WORDS[Number(digit)]})`)));
const TENS = String.raw`(?:dieci|(?:un|do|tre|quattor|quin|se)dici|dici\p{L}+|(?:ven|tren|quaran|cinquan|sessan|settan|ottan|novan)t\p{L}+)`;
const TWO_DIGITS = `(?:${spaced(ANY_DIGIT, ANY_DIGIT)}|${spaced(TENS, `${ANY_DIGIT}?`)})`;
const MONTH_LETTER = String.raw`(?:[A-EHLMPR-T]|acca|elle|emme|erre|esse|[bcdpt]i)(?:\s+(?:come|di)\s+\p{L}+)?`;
const CODE_SHAPE = spaced('[A-Z]{3}', '[A-Z]{3}', `(?:[\\dLMNP-V]{2}[A-EHLMPR-T][\\dLMNP-V]{2}|${spaced(TWO_DIGITS, MONTH_LETTER, TWO_DIGITS)})`);
const CODE_WORD = /\b(?:codice|c\.?\s?f)\b/iu;
const CAPITALISED = /(?<![\p{L}\p{M}\d])\p{Lu}[\p{L}\p{M}'’ʼ\p{Pd}]+(?![\p{L}\p{M}\d])/gu;
const NOT_A_NAME = /^(?:[^aeiouy]+|\p{L}(?:\p{Pd}\p{L})+|(?:cog)?nome|nat[oa]|cf|codice|fiscale|data|nascita|eta|sesso|indirizzo|residen(?:te|za)|via|telefono|paziente|signora?)$/u;
const SAME_LINE = /^[^\S\n]+$/u;
const LABELS_ONLY = /^[\s,:]*(?:(?:e\s+)?(?:cog)?nome[\s,:]*)*$/iu;

function identityPassage({ document, text }: IdentitySource, start: number, end: number, nearby = false): IdentityPassage {
    const before = `${text.slice(Math.max(0, start - 200), start)}X`.split(SENTENCE_START).slice(-2).join('').slice(0, -1);
    const [after = '', following = '', later = ''] = text.slice(end, end + (nearby ? 240 : 120)).split(SENTENCE_START);
    const next = BIRTH_SENTENCE.test(following) ? following + later : following;
    const names = (heard: string) => OTHER_PERSON.test(foldPatientName(`${before} ${heard}`)) || (nearby && CHILD.test(heard) && !CHILD.test(before));
    const relative = names(after) || (nearby && names(after + next) && 'after');
    return { document, text: (before + text.slice(start, end) + after + (relative === 'after' ? next : '')).trim(), relative };
}

function preferRelative<T extends { passage: IdentityPassage }>(found: Map<string, T>, key: string, value: T) {
    const weight = ({ passage }: T) => [false, 'after', true].indexOf(passage.relative);
    if (!found.has(key) || weight(value) > weight(found.get(key)!)) found.set(key, value);
}

function nameRuns(text: string, taxCode: string) {
    const prefix = taxCode.slice(0, 6);
    const namesCode = CODE_WORD.test(text);
    const letters = `(${spaced(prefix.slice(0, 3), prefix.slice(3))})(?![\\p{L}\\d])`;
    const readable = text.replace(new RegExp(`(?<![\\p{L}\\d])(?:${writtenCode(taxCode)}|${CODE_SHAPE}|${letters})`, 'giu'), (code, bare) =>
        bare && !namesCode ? code : '0'.repeat(code.length));
    const runs: Array<{ words: NameWord[]; continues: boolean }> = [];
    let end = 0;
    for (const { 0: word, index } of readable.matchAll(CAPITALISED)) {
        if (word.replace(/\P{L}/gu, '').toUpperCase() === prefix || NOT_A_NAME.test(foldPatientName(word))) continue;
        const gap = readable.slice(end, index);
        const run = runs.at(-1);
        end = index + word.length;
        const next = { text: word, start: index, end };
        if (run && SAME_LINE.test(gap)) run.words.push(next);
        else runs.push({ words: [next], continues: Boolean(run) && LABELS_ONLY.test(gap) });
    }
    return runs;
}

export function findTaxCodeNames(sources: readonly IdentitySource[], taxCode: string): TaxCodeName[] {
    const prefix = taxCode.slice(0, 6);
    const found = new Map<string, TaxCodeName>();
    const matches = (words: NameWord[], given: boolean) => [1, 2, 3].some(size => size <= words.length
        && taxCodeNamePart(words.slice(0, size).map(word => word.text).join(''), given) === (given ? prefix.slice(3) : prefix.slice(0, 3)));
    for (const source of sources) {
        const runs = nameRuns(source.text, taxCode);
        const pair = (head: NameWord[], tail: () => NameWord[]) => {
            for (const given of [false, true]) {
                if (!matches(head, given)) continue;
                const rest = tail();
                if (!matches(rest, !given)) continue;
                const [lastName, firstName] = (given ? [rest, head] : [head, rest]).map(words => formatPatientNamePart(words.map(word => word.text).join(' ')));
                const key = foldPatientName(`${firstName}|${lastName}`);
                preferRelative(found, key, { firstName: firstName!, lastName: lastName!, passage: identityPassage(source, head[0]!.start, rest.at(-1)!.end) });
            }
        };
        for (const [index, { words }] of runs.entries()) {
            for (let start = 0; start < words.length - 1; start++) {
                for (let size = 1; size <= 4 && start + size < words.length; size++) pair(words.slice(start, start + size), () => words.slice(start + size));
            }
            const next = runs[index + 1];
            if (next?.continues && words.length <= 4) pair(words, () => next.words);
        }
    }
    return [...found.values()];
}

export function findTaxCodePassage(sources: readonly IdentitySource[], taxCode: string): IdentityPassage | undefined {
    const code = new RegExp(`(?<![\\p{L}\\d])${writtenCode(taxCode)}(?![\\p{L}\\d])`, 'giu');
    const passages = sources.flatMap(source => Array.from(source.text.matchAll(code), ({ 0: text, index }) => identityPassage(source, index, index + text.length)));
    return passages.find(passage => passage.relative) ?? passages[0];
}

const NAME_CUE = /(?<!\p{L})(?:(?:sig(?:nor[aei]?|\.?\s?ra)?\.?|paziente|assistit[oa]|neonat[oa]|bambin[oa]|(?:si|mi)\s+chiam[ao]|sono|nome|visito|visita\s+di)[\s:,]+)+/giu;
const SPOKEN_WORD = String.raw`(?!Dott(?:or(?:e|essa)?)?(?!\p{L}))\p{Lu}[\p{L}\p{M}'’ʼ\p{Pd}]+`;
const SPOKEN_NAME = new RegExp(String.raw`${SPOKEN_WORD}(?:(?:[^\S\n]+|[\s,]+[Cc]ognome[\s:,]+)${SPOKEN_WORD}){0,3}`, 'uy');

export function findSpokenNames(sources: readonly IdentitySource[]): SpokenName[] {
    const found = new Map<string, SpokenName>();
    for (const source of sources) {
        for (const { 0: cue, index } of source.text.matchAll(NAME_CUE)) {
            const start = SPOKEN_NAME.lastIndex = index + cue.length;
            const [written = ''] = SPOKEN_NAME.exec(source.text) ?? [];
            const words = Array.from(written.matchAll(/[^\s:,]+/gu), ([word]) => word).filter(word => !NOT_A_NAME.test(foldPatientName(word)));
            if (words.length < (cue.includes(':') ? 2 : 1)) continue;
            const name = formatPatientNamePart(words.join(' '));
            preferRelative(found, foldPatientName(name), { name, passage: identityPassage(source, start, start + written.length, true) });
        }
    }
    return [...found.values()];
}

const PARTICLE = /^(?:de|di|da|del|della|dello|dei|degli|dal|dalla|la|lo|li)$/iu;
export function spokenPerson({ name, passage }: SpokenName): { firstName: string; lastName: string } | undefined {
    const words = name.split(' ');
    if (passage.relative === true || words.length < 2) return;
    let family = words.length - 1;
    while (family > 1 && PARTICLE.test(words[family - 1]!)) family--;
    return { firstName: words.slice(0, family).join(' '), lastName: words.slice(family).join(' ') };
}

export type SpokenBirth = ({ birthDate: string; birthYear?: undefined } | { birthYear: number; birthDate?: undefined }) & { passage: IdentityPassage };
export function findSpokenBirths(sources: readonly IdentitySource[]): SpokenBirth[] {
    const found = new Map<string, SpokenBirth>();
    for (const source of sources) {
        for (const { index } of source.text.matchAll(new RegExp(BIRTH_CUE, 'giu'))) {
            const text = source.text.slice(index, index + 90), read = writtenBirth(text), year = /^(?:nat[oa]\s+nel|classe)\s+(\d{4})\b/iu.exec(text);
            const excerpt = read && text.startsWith(read.excerpt) ? read.excerpt : year?.[0];
            if (!excerpt) continue;
            const value = excerpt === read?.excerpt ? { birthDate: read.value } : { birthYear: Number(year![1]) };
            preferRelative(found, JSON.stringify(value), { ...value, passage: identityPassage(source, index, index + excerpt.length, true) });
        }
    }
    return [...found.values()].filter(({ passage, birthDate, birthYear }) => passage.relative !== true && (birthDate ?? String(birthYear)) >= '1850');
}

const NUMBER_WORDS = [...DIGIT_WORDS, 'dieci', 'undici', 'dodici', 'tredici', 'quattordici', 'quindici', 'sedici', 'diciassette', 'diciotto', 'diciannove',
    ...['venti', 'trenta', 'quaranta', 'cinquanta', 'sessanta', 'settanta', 'ottanta', 'novanta'].flatMap(tens =>
        ['', ...DIGIT_WORDS.slice(1)].map(unit => (tens + unit).replace(/[ai](?=[uo])/u, '')))];
const NUMBER_WORD = new RegExp(`(?<!\\p{L})(?:${NUMBER_WORDS.map(word => word.replace(/e$/u, '[eé]')).join('|')})(?!\\p{L})`, 'giu');
const L = '[A-Z]', D = '[\\dLMNP-V]';
const WRITTEN_CODES = new RegExp(`(?<![\\p{L}\\d])(?=(${spaced(L, L, L, L, L, L, D, D, L, D, D, L, D, D, D, L)})(?![\\p{L}\\d]))`, 'giu');

export function findWrittenTaxCodes(sources: readonly IdentitySource[]): WrittenTaxCode[] {
    const found = new Map<string, WrittenTaxCode>();
    for (const source of sources) {
        const digits = source.text.replace(NUMBER_WORD, word => String(NUMBER_WORDS.indexOf(word.toLowerCase().replace('é', 'e'))).padEnd(word.length));
        for (const { index, 1: written = '' } of digits.matchAll(WRITTEN_CODES)) {
            const taxCode = written.replace(/[^A-Z\d]/giu, '').toUpperCase();
            if (isValidItalianTaxCode(taxCode)) preferRelative(found, taxCode, { taxCode, passage: identityPassage(source, index, index + written.length) });
        }
    }
    return [...found.values()];
}
