import type { DossierStepEntryRelative } from './dossier-step-entries-contract';
import lexicon from '../../../native/contracts/clinical-context-lexicon.json' with { type: 'json' };

const WORD = /[0-9]+(?:[.,][0-9]+)*|[\p{L}\p{M}]+/gu;

const normalize = (text: string) => text.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase();

export function clinicalTokens(text: string): Array<{ text: string; start: number; end: number; numeric: boolean }> {
    return Array.from(text.matchAll(WORD), (match) => {
        const raw = match[0];
        const start = match.index;
        return { text: normalize(raw), start, end: start + raw.length, numeric: /^[0-9]/u.test(raw) };
    });
}

const EXPANDED_ABBREVIATIONS = new Map([['sosp', { next: /^\.[ \t]*dal\b/iu, word: 'sospesa' }], ['neg', { next: /^\.[ \t]*per\b/iu, word: 'negativa' }]]);

function expandedAbbreviation(word: string, text: string, end: number): string | undefined {
    const expansion = EXPANDED_ABBREVIATIONS.get(word);
    return expansion?.next.test(text.slice(end)) ? expansion.word : undefined;
}

function cueTokens(text: string) {
    const tokens = clinicalTokens(text);
    for (const token of tokens) token.text = expandedAbbreviation(token.text, text, token.end) ?? token.text;
    return tokens;
}

const words = (text: string) => clinicalTokens(text).map((token) => token.text);
const phrases = (entries: readonly string[]) => entries.map((entry) => normalize(entry).split(/\s+/u))
    .sort((left, right) => right.length - left.length);
const negation = phrases(lexicon.negation);
const suspension = phrases(lexicon.suspension);
const family = phrases(lexicon.family);
const exemptionRevocation = phrases(lexicon.exemptionRevocation);

function matchAt(passage: readonly string[], at: number, entries: readonly string[][]): readonly string[] | undefined {
    return entries.find((entry) => entry.every((word, offset) => word.endsWith('*')
        ? passage[at + offset]?.startsWith(word.slice(0, -1))
        : passage[at + offset] === word));
}

function firstCue(passage: readonly string[], entries: readonly string[][]): number {
    return passage.findIndex((_, index) => Boolean(matchAt(passage, index, entries)));
}

export function hasNegation(text: string): boolean {
    return negationCues(text).next().done === false;
}

export function* negationCues(text: string): Generator<{ text: string; index: number }> {
    const tokens = cueTokens(text);
    const passage = tokens.map((token) => token.text);
    for (let at = 0; at < tokens.length; at += 1) {
        const cue = matchAt(passage, at, negation);
        if (!cue) continue;
        const index = tokens[at].start;
        at += cue.length - 1;
        yield { text: text.slice(index, tokens[at].end), index };
    }
}

export function hasSuspension(text: string): boolean {
    return firstSuspensionOffset(text) >= 0;
}

export function firstSuspensionOffset(text: string): number {
    const tokens = cueTokens(text);
    return tokens[firstCue(tokens.map((token) => token.text), suspension)]?.start ?? -1;
}

export const { suspensionHeadings, familyHeadings } = lexicon;
export const legacyPreparedNegation = new Set(lexicon.legacyPreparedNegation);
export const legacyPreparedFamily = new RegExp(lexicon.legacyPreparedFamily, 'u');
export const legacySectionFamily = new RegExp(String.raw`\b(?:${lexicon.legacySectionFamily})\b`, 'iu');
export const legacySectionNegation = new RegExp(String.raw`\b(?:${lexicon.legacySectionNegation})\b`, 'iu');
const STRUCTURED_KINDS = new Set(['therapy', 'diagnosis', 'observation', 'exemption']);
export const structuredContextApplies = (kind: string) => STRUCTURED_KINDS.has(kind);
const HISTORICAL_STATUSES = new Set<string | undefined>(['suspended', 'completed']);
export const isHistoricalTherapy = (status: string | undefined) => HISTORICAL_STATUSES.has(status);

const headingStart = /^[ \t]*(?:#{1,6}[ \t]*)?([\p{L}][\p{L}\p{M} \t'’()/.-]*):/u;
const markdownHeading = /^[ \t]*#{1,6}[ \t]+([\p{L}][\p{L}\p{M}\p{N} \t'’()/.-]*)[ \t]*\r?$/u;
export const labelSource = (label: string, separator = String.raw`\s+`) => label.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&').replace(/ /gu, separator);
export const activeTherapyTitle = String.raw`(?:terapia\s+(?:in\s+atto|attuale|in\s+corso)|farmaci\s+in\s+uso)`;
const suspensionTitles = suspensionHeadings.map(label => labelSource(label, String.raw`(?:[ \t]+|[ \t]*:[ \t]*)`));
const suspensionHeading = String.raw`^[ \t]*(?:#{1,6}[ \t]*)?(${suspensionTitles.join('|')})[ \t]*:?[ \t]*\r?$`;
const listHeading = /^[ \t]*(?:#{1,6}[ \t]*)?([\p{L}][\p{L}\p{M} \t'’(),/.-]*):[ \t]*\r?$/u;
const bareSection = String.raw`^[ \t]*(${activeTherapyTitle.replaceAll(String.raw`\s+`, String.raw`[ \t]+`)})[ \t]*\r?$`;
const standaloneHeading = new RegExp(`${suspensionHeading}|${listHeading.source}|${markdownHeading.source}|${bareSection}`, 'imu');
const allHeadings = new RegExp(standaloneHeading, 'gimu');

function standaloneLabel(match: RegExpMatchArray) {
    const raw = match[1] ?? match[2] ?? match[3] ?? match[4];
    return { raw, label: raw.replace(/[ \t]*:[ \t]*/u, ' ').replace(/[ \t]+/gu, ' ').trim() };
}

export function* clinicalHeadings(text: string) {
    for (const match of text.matchAll(allHeadings)) {
        const { raw, label } = standaloneLabel(match);
        yield { index: match.index, label, labelStart: match.index + match[0].indexOf(raw),
            start: match.index + match[0].length, boundaryOnly: Boolean(match[4]) };
    }
}

const abbreviations = new Set(lexicon.abbreviations);

function endsSentence(text: string, at: number): boolean {
    if (text[at] !== '.') return '\n\r!?'.includes(text[at]!);
    const next = text[at + 1] ?? '';
    if (/[\p{L}\p{N}]/u.test(next)) return false;
    const word = normalize(/[\p{L}\p{M}]+$/u.exec(text.slice(Math.max(0, at - 32), at))?.[0] ?? '');
    return !next || !(abbreviations.has(word) || expandedAbbreviation(word, text, at));
}

function* sentenceSpans(text: string, start: number, end: number) {
    let from = start;
    while (from > 0 && !endsSentence(text, from - 1)) from -= 1;
    for (let at = start; at < text.length; at += 1) {
        if (!endsSentence(text, at)) continue;
        yield { start: from, end: at + 1 };
        if (at + 1 >= end) return;
        from = at + 1;
    }
    yield { start: from, end: text.length };
}

function lineHeading(line: string) {
    const standalone = standaloneHeading.exec(line);
    if (standalone) {
        const { label } = standaloneLabel(standalone);
        return { label, length: standalone[0].length, suspended: Boolean(standalone[1]), active: Boolean(standalone[4]),
            inherits: !headingStart.test(line) && !markdownHeading.test(line) };
    }
    const inline = headingStart.exec(line) ?? /^([\p{Lu} ]{4,}|[Aa]namnesi familiare)$/u.exec(line);
    return inline && !/^\d/u.test(line.slice(inline[0].length).trimStart())
        ? { label: inline[1], length: inline[0].length, suspended: false, active: false, inherits: false } : null;
}

export function contextHeading(text: string, sentenceStart: number, wrappedExemption = false): string {
    let end = sentenceStart > 0 ? text.lastIndexOf('\n', sentenceStart - 1) : -1;
    const lineEnd = text.indexOf('\n', sentenceStart);
    const current = text.slice(sentenceStart, lineEnd < 0 ? text.length : lineEnd).split(/(?<=[.!?])\s+/u, 1)[0]!;
    const inline = lineHeading(current) ?? text.slice(end + 1, sentenceStart).split(/(?<=[.!?])\s+/u).reverse().map(lineHeading).find(Boolean);
    if (inline) return inline.label;
    const labels: string[] = [];
    let inActiveList = false;
    while (end >= 0) {
        const from = end === 0 ? 0 : text.lastIndexOf('\n', end - 1) + 1;
        const previous = text.slice(from, end);
        if (!previous.trim()) break;
        const heading = lineHeading(previous);
        if (heading) {
            const body = previous.slice(heading.length).trim();
            if (body) break;
            if (heading.active) inActiveList = true;
            const superseded = inActiveList && heading.suspended;
            if (!heading.active && !superseded) labels.push(heading.label);
            if (wrappedExemption && from > 0 && /^esenzion[ei][ \t]*:$/iu.test(previous.trim())) {
                const lead = text.slice(text.lastIndexOf('\n', from - 2) + 1, from - 1).trim();
                const clause = lead.split(/[.!?;:]/u).at(-1) ?? '';
                labels.push(clause);
            }
            if (!heading.inherits && !superseded) break;
        }
        end = from - 1;
    }
    return labels.join(' ');
}

export interface ClinicalContext { negated: boolean; family: boolean; suspended: boolean }

export const RELATIVE_FORMS: Readonly<Record<DossierStepEntryRelative, RegExp>> = {
    mother: /\b(?:madre|mamma)\b/u,
    father: /\b(?:padre|papa)\b/u,
    spouse: /\b(?:coniuge|moglie|marito|consorte|compagn[oa]|convivente)\b/u,
    son: /\bfigli[oi]\b/u,
    daughter: /\bfigli[ae]\b/u,
    brother: /\bfratell[oi]\b/u,
    sister: /\bsorell[ae]\b/u,
    other_relative: /\b(?:familiar[ei]|nonn[oaie]|zi[oaie]|nipot[ei]|cugin[oaie]|suocer[oaie]|cognat[oaie]|genitor[ei])\b/u,
    companion: /\b(?:accompagnat(?:ore|rice)|caregiver|badante|amic[oa])\b/u,
};

export const ANY_RELATIVE = new RegExp(Object.values(RELATIVE_FORMS).map((form) => form.source).join('|'), 'u');
const relativeTaking = new RegExp(String.raw`(?:${ANY_RELATIVE.source})\s+(?:assume|prende|usa|continua)\b`, 'iu');
export const therapyInformant = new RegExp(String.raw`(?:${ANY_RELATIVE.source})\s+(?:riferisce|dice|racconta|segnala)\b`, 'iu');
const patientReport = new RegExp(String.raw`${therapyInformant.source}\s+che\s+(?=(?:il paziente|la paziente|assume|prende|usa|continua|sta prendendo|ha iniziato|ha sospeso)\b)`, 'iu');

export function headingQualifiers(label: string, kind?: string): ClinicalContext {
    const passage = cueTokens(label).map(token => token.text);
    const subject = kind === 'therapy' ? label.replace(patientReport, '') : label;
    return {
        negated: firstCue(passage, negation) >= 0,
        family: (kind === 'therapy' && relativeTaking.test(subject))
            || firstCue(subject === label ? passage : cueTokens(subject).map(token => token.text), family) >= 0,
        suspended: firstCue(passage, suspension) >= 0 || (kind === 'therapy' && /\b(?:smess[oa]|interrott[oa])\b/iu.test(label)) || (kind === 'exemption' && firstCue(passage, exemptionRevocation) >= 0),
    };
}

type Span = { start: number; end: number };

function qualitativeResult(passage: string, values: Readonly<Record<string, string>>): Span | undefined {
    const result = words(values.value ?? '');
    if (!lexicon.qualitativeResults.includes(result.join(' '))) return;
    const display = words(values.display ?? '');
    if (!display.length) return;
    const tokens = clinicalTokens(passage);
    const expected = [...display, ...result];
    const at = tokens.findIndex((_, index) => expected.every((word, offset) => tokens[index + offset]?.text === word));
    if (at < 0) return;
    const first = tokens[at + display.length];
    const last = tokens[at + expected.length - 1];
    const between = passage.slice(tokens[at].start, last.end);
    if (/[.!?;\r\n]/u.test(between)) return;
    return { start: first.start, end: last.end };
}

function clinicalContext(kind: string, text: string, start: number, end: number, ignoredNegation?: Span): ClinicalContext {
    const context = { negated: false, family: false, suspended: false };
    for (const span of sentenceSpans(text, start, end)) {
        const passage = text.slice(span.start, span.end);
        const sentence = headingQualifiers(passage, kind);
        const heading = headingQualifiers(contextHeading(text, span.start, kind === 'exemption'), kind);
        const negated = ignoredNegation
            ? [...negationCues(passage)].some(cue => span.start + cue.index < ignoredNegation.start
                || span.start + cue.index + cue.text.length > ignoredNegation.end)
            : sentence.negated;
        context.negated ||= negated || heading.negated;
        context.family ||= sentence.family || heading.family;
        context.suspended ||= sentence.suspended || heading.suspended;
    }
    return context;
}

export function sentencesAround(text: string, start: number, end: number): Span {
    return [...sentenceSpans(text, start, end)].reduce((range, span) => ({ start: Math.min(range.start, span.start), end: Math.max(range.end, span.end) }), { start, end });
}

export function clinicalSentencesAround(text: string, start: number, end: number): string {
    const around = sentencesAround(text, start, end);
    return text.slice(around.start, around.end);
}

export function clinicalSentence(text: string, start: number, end: number) {
    const span = sentenceSpans(text, start, start + 1).next().value ?? { start, end };
    return { after: text.slice(Math.min(end, span.end), span.end), passage: text.slice(span.start, span.end) };
}

export function clinicalFactContext(kind: string, values: Readonly<Record<string, string>>, text: string, start: number, end: number): ClinicalContext {
    const result = kind === 'observation' ? qualitativeResult(text.slice(start, end), values) : undefined;
    return clinicalContext(kind, text, start, end, result && { start: start + result.start, end: start + result.end });
}

export function contextReview(context: ClinicalContext, allowsSuspension = false): string {
    return [
        context.negated && 'negation',
        context.suspended && !allowsSuspension && 'suspension',
        context.family && 'family',
    ].filter(Boolean).join(',');
}

export const legacyIcdPattern = new RegExp(String.raw`\bICD[-\s]?(9|10)(?:[-\s]?CM)?\s*[:.]?\s*([A-Z]?\d{2,3}(?:\.\d{1,2})?)\b`
    + String.raw`\s*[-–:]?\s*((?:(?!\bICD\b|\bICD[-\s]?\d|\b(?:${lexicon.legacyIcdDescriptionStop})\w*\b)[^\n.;]){0,160})`, 'giu');

const nearby = String.raw`(?:(?:accompagnat|assistit)[oa]\s+da(?:l|lla|llo)?|(?:vive|abita)\s+con(?:\s+(?:il|la|i|le))?)\s+`;
const accompanied = new RegExp(String.raw`${nearby}(?:${ANY_RELATIVE.source})\s*,(?!\s*(?:affett|portat|con\b|che\b|anche\b|a sua volta\b|(?:il|la) quale\b))`, 'iu');
const visitInformant = new RegExp(String.raw`${therapyInformant.source}|\b(?:secondo\s+(?:il|la|lo)|riferit[oaie]\s+da(?:l|lla|llo)?)\s+(?:${ANY_RELATIVE.source})`, 'iu');
const otherPerson = new RegExp(String.raw`${ANY_RELATIVE.source}|\b(?:un terzo|il vicino(?!\s+al)|la vicina(?!\s+al)|vicin[oa] di casa|collega|coinquilin[oa]|familiarità|in famiglia)\b`, 'iu');
const person = String.raw`(?:${otherPerson.source}|(?<!\p{L})(?:papà|${lexicon.family.join('|').replaceAll('*', String.raw`\p{L}*`)}|partner|fidanzat[oa]|nuora|genero)(?!\p{L}))`;
const ownReport = /^\W*(?:(?:il|la|i|le|una?|un'|l'|del|della|di)\s*)?(?:su[oae]|suoi|propri\p{L}*)(?!\p{L})/iu;

export function visitSubject(source: string, start: number, end: number) {
    const passage = clinicalSentencesAround(source, start, end);
    const speaker = visitInformant.exec(passage);
    const told = speaker ? passage.slice(speaker.index + speaker[0].length) : '';
    const rest = passage.replace(accompanied, '').replace(visitInformant, '');
    const other = otherPerson.test(rest) || headingQualifiers(rest).family || ownReport.test(told);
    const excluded = other || headingQualifiers(contextHeading(source, start)).family || /^\s+(?:di\b|che\s+(?!(?:il|la) paziente\b))/iu.test(told);
    const by = speaker ? 'caregiver' : /\b(?:riferisce|riferit[oa]|segnala|racconta|dice)\b/iu.test(rest) ? 'patient' : undefined;
    return { excluded, by, passage } as const;
}

const verb = String.raw`(?:è|era|sono|ha|ho|aveva|sta|prende|assume|usa|continua|prosegue|presenta|soffre|riferisce|risulta|porta|dice|vive|abita|lavora|dorme|cammina|mangia|viene|segue|aiuta|assiste|prescrivo|richiedo|programmo|confermo)(?!\p{L})`;
const unfinished = String.raw`(?<!\p{L})(?:${person}|non|nega|senza|nessun|(?<!: ?)nessun[oa]|mai|più|mica|né|neanche|nemmeno|neppure|rifiut\p{L}*|smentisce|ancora|anche|ed?|o|ma|che|se|il|lo|la|i|gli|le|una?|di|ad?|in|con|per|tra|fra|su|(?:d[ae]|a|ne|su|co)(?:l|llo|lla|i|gli|lle)|da|esclus[oaie]|esclud[eo]|negat[oaie]|assenza|(?<![^\n])(?:no|sospes[oaie])|avuto|stat[oa]|affett[oa]|propri[aeio]|su[oae]|suoi|h[ao] (?:preso|assunto|usato|sospeso|smesso|interrotto|iniziato)|${verb})`;
const title = String.raw`[\p{L} '(),/.-]+`;
const patient = String.raw`(?:(?:il|la) paziente|l' ?assistit[oa]|(?:il |la )?nostr[oa] assistit[oa])(?!\p{L})`;
const lowercaseLine = /(?<=[^.!?:\n])\n+(?=\p{Ll})/gu;
const unfinishedLine = new RegExp(String.raw`(?<=${unfinished}…?|'|(?<!^${title}):)\n+|(?<=[,;…(-])\n+(?!${patient})`, 'gimu');
const titledRow = new RegExp(String.raw`(?<=^(?!(?:(?:il|la) )?${person})${title}:.+)\n+(?=${title}:)`, 'gimu');
export const anyPerson = new RegExp(person, 'iu');
const patientSubject = new RegExp(String.raw`(?:(?:^|[,;:] *|\bche )${patient} (?!riferisce|dice|porta)|\b(?:col|con (?:il|la)) ${person} ${patient} )(?=${verb})`, 'iu');
const governed = new RegExp(String.raw`^${verb}(?:(?!(?<!\p{L})${verb})[^,;:])*$`, 'iu');
const possessive = /(?<!\p{L})(?:propri[aeio]|su[oae]|suoi|mi[ao]|sé|l[eu]i stess[oa]|(?:anche|pure) l[eu]i|a sua volta)(?!\p{L})/iu;
const unfinishedSubject = new RegExp(String.raw`(?<!anamnesi |${nearby})(?!familiarità)${person}(?:(?!(?<!\p{L}|\bche (?:\p{L}{2,3} )?)${verb}|\n+${patient})(?:[^.!?\r]|\.(?=[\p{L}\p{N}])))*`, 'giu');
const patientSentence = new RegExp(String.raw`(?<=[.!?]|(?<!${unfinished})…) (?=${patient})`, 'giu');
const minorFindings = ['febbre', 'dolor[ei]', 'tosse', 'dispnea', 'nausea', 'vomito', 'cefalea', 'vertigin[ei]', 'edem[ai]', 'mialgi[ae]', 'prurito', 'palpitazion[ei]', 'diarrea', 'stipsi', 'ipoglicemi[ae]',
    'effett[oi] collateral[ei]', 'disturb[oi]', 'sintom[oi]', 'cadut[ae]', 'sanguinament[oi]', 'segni di infezione', 'fuma', 'beve', 'mai fumato'];

const completeLine = new RegExp(String.raw`^(?:(?:${nearby}|presente (?:la|il) |ha (?:due|tre|quattro) )${person})$`, 'iu');
const interrupted = /\b(?:che|niente|nulla|non|neg\w*|senza|nessun\w*|mai|mica|sment\w*|rifiut\w*|esclus\w*|assenza)\b/iu;
const change = /\b(?:anzi|corregg\w*|sostitui\w*|to(?:l[gt]|gl)\w*|sme[st]\w*|(?:passo|passiamo) a|fino a\w*|lo (?!toller)\p{L}+|la \p{L}+(?:o|iamo)|l'h\w+)(?!\p{L})/iu;
const namedDrug = /^(?:sospes[ao]|interrott[ao]|smess[ao]) (?:il |la |l')?([\p{L}-]+(?:pril|sartan|statina|ololo|formina|prazolo|aspirina))[.!?]?$/iu;
const ownPredicate = new RegExp(String.raw`^(?:(?:il|la|i|le) )?${person} ${verb} `, 'iu');
const participle = /(?<!\p{L})(?!rinnovat|riconosciut|rilasciat|ottenut)\p{L}+(?:at|it|ut|lt|ss|tt|rs|es)[oaie](?!\p{L})/iu;
export const expired = (line: string) => /\baveva\b/iu.test(line) || participle.test(line.replace(/non ancora scadut[oa]/giu, ''));

export function spokenLines(text: string): string {
    return text.replace(/^[^\n]+(?=\n+\p{Lu})/gmu, line => completeLine.test(line) ? line + '\r' : line)
        .replace(/^(?:ANAMNESI [\p{Lu} ]+|[Aa]namnesi familiare)(?=\n)/gmu, '\r$&\r')
        .replace(titledRow, '\r').replace(lowercaseLine, '\t').replace(unfinishedLine, '\t')
        .replace(unfinishedSubject, subject => subject.replace(/\n+/gu, '\t')).replace(/\r\n*|(?<=:)\n+/gu, '\n').replace(patientSentence, '\n')
        .replace(/(?<![^.!?\n])[^.!?\n]+\n+/gu, line => interrupted.test(line) && !/:\n/u.test(line) ? line.trimEnd() + '\t' : line);
}

const next = '(?:[,;:] (?:(?:e|ma|però) )?| (?:e|ma|però) )';
const resumes = new RegExp(String.raw`^(?:$|[.!?]|\n|${next}(?:${patient} )?${verb})`, 'iu');
export const spokenDenial = /(?<!\p{L})(?:mai|mica|né|neanche|nemmeno|neppure|rifiut\p{L}*|smenti\p{L}*|fals[oa]|priv[oa] di|indenne|niente|nulla|anzi|macché|cancella|scus[ai]|corregg\p{L}*|error[ei])(?!\p{L})/iu;

export function minorDenials(voice: string) {
    const finding = `(?:${minorFindings.filter(name => !voice.includes(name.split(/[[ ]/u)[0]!)).join('|')})(?: (?:toracic|addominal)[aeio])?`;
    const denial = String.raw`(?:(?:nega|senza|nessun[oa]?|non(?: (?:ha|riferisce|lamenta|accusa|presenta))?) ${finding}(?: (?:né|e|o) ${finding})*|nega altre allergie|non ha avuto altri episodi|mai fumato${voice.includes('esenzione') ? '|non ancora scadut[oa]' : ''})(?!\p{L})`;
    const chain = new RegExp(String.raw`(?<!\p{L})${denial}(?:${next}${denial})*`, 'giu');
    return (text: string, before = Infinity) => text.replace(chain, (match, at) =>
        at + match.length <= before && resumes.test(text.slice(at + match.length)) ? ' '.repeat(Number.isFinite(before) ? match.length : 1) : match);
}

export function spokenContext(prefix: string, hit: string, suffix: string, after: string, voice: string, name: string) {
    const clean = minorDenials(voice);
    const retracts = (part: string) => {
        const reply = clean(part).trim(), other = namedDrug.exec(reply)?.[1]?.toLowerCase(), count = words(reply).length;
        return (!other || voice.includes(other)) && count <= 7 && [hasNegation(reply), hasSuspension(reply), change.test(reply), spokenDenial.test(reply),
            anyPerson.test(reply) && !ownPredicate.test(reply) && !headingStart.test(reply), participle.test(reply) && /^(?:è )?\p{L}+[.!?]?$/iu.test(reply)].some(Boolean);
    };
    const withdrawn = retracts(after), revised = retracts(suffix.replace(/^\s*[,;:]\s*/u, ''));
    const cleaned = clean(prefix + hit + suffix, Number.MAX_SAFE_INTEGER), at = prefix.length;
    const before = cleaned.slice(0, at + Math.max(0, hit.toLowerCase().indexOf(name.toLowerCase())));
    const subject = patientSubject.exec(before);
    const family = anyPerson.test(cleaned) && (!subject || [!governed.test(before.slice(subject.index + subject[0].length)),
        anyPerson.test(cleaned.slice(subject.index + subject[0].length)), possessive.test(cleaned)].some(Boolean));
    const negation = cleaned.length > 4000 ? hasNegation(cleaned) ? 'denied' : undefined : visitNegation(cleaned, at, at + hit.length, name);
    const doubt: 'subject' | 'negation' | undefined = [negation, revised, spokenDenial.test(cleaned), cleaned.length <= 4000 && hasNegation(cleaned.slice(0, at) + ' ' + cleaned.slice(at + hit.length))].some(Boolean) ? 'negation' : family ? 'subject' : undefined;
    const changed = [withdrawn, revised, /\b(?:al posto di|invece di|fino a\w*|(?:era|stat[oa]|già) in terapia)\b/iu.test(cleaned), change.test(cleaned.slice(before.length))].some(Boolean);
    return { family, negation, doubt, withdrawn, changed };
}

const separateFinding = /^(?:nega|senza)\s+(?!(?:di|che|il|la|lo|tutto|alcun\w*|conferm\w*|eviden\w*|riscontr\w*|document\w*|prov[ae]|certezz\w*)\b)\p{L}/iu;
const deniesBefore = /^(?:esclus|escluder|negat|negativ|assent|no$)/iu;

export function visitNegation(source: string, start: number, end: number, name: string): 'denied' | 'unclear' | undefined {
    const named = name.trim() ? new RegExp(labelSource(name.trim()), 'iu').exec(source.slice(start, end)) : null;
    const from = start + (named?.index ?? 0), to = named ? from + named[0].length : end;
    let result: 'unclear' | undefined;
    for (const span of sentenceSpans(source, from, to)) {
        if (headingQualifiers(contextHeading(source, span.start)).negated) return 'denied';
        for (const cue of negationCues(source.slice(span.start, span.end))) {
            const at = span.start + cue.index, after = at + cue.text.length;
            if (at > from && after <= to) continue;
            const before = at <= from;
            const joined = !/[,;:]/u.test(before ? source.slice(after, from) : source.slice(to, at));
            if (joined && (before || deniesBefore.test(cue.text))) return 'denied';
            if (before || !separateFinding.test(source.slice(at, span.end))) result = 'unclear';
        }
    }
    return result;
}
