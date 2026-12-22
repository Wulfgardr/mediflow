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

function* sentenceSpans(text: string, start: number, end: number) {
    let from = start > 0 ? text.lastIndexOf('\n', start - 1) + 1 : 0;
    const lineStart = from;
    for (const match of text.slice(lineStart).matchAll(/[\n\r.!?]/gu)) {
        const at = lineStart + match.index;
        if (match[0] === '.') {
            const next = text[at + 1] ?? '';
            if (/[\p{L}\p{N}]/u.test(next)) continue;
            const word = normalize(/[\p{L}\p{M}]+$/u.exec(text.slice(Math.max(0, at - 32), at))?.[0] ?? '');
            if (next && (abbreviations.has(word) || expandedAbbreviation(word, text, at))) continue;
        }
        const to = at + 1;
        const span = { start: from, end: to };
        if (to > start) yield span;
        if (to >= end) return;
        from = to;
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
    const inline = headingStart.exec(line);
    return inline && !/^\d/u.test(line.slice(inline[0].length).trimStart())
        ? { label: inline[1], length: inline[0].length, suspended: false, active: false, inherits: false } : null;
}

export function contextHeading(text: string, sentenceStart: number, wrappedExemption = false): string {
    let end = sentenceStart > 0 ? text.lastIndexOf('\n', sentenceStart - 1) : -1;
    const lineEnd = text.indexOf('\n', sentenceStart);
    const line = text.slice(end + 1, lineEnd < 0 ? text.length : lineEnd);
    const inline = lineHeading(text.slice(sentenceStart, lineEnd < 0 ? text.length : lineEnd)) ?? lineHeading(line);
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

export function clinicalSentencesAround(text: string, start: number, end: number): string {
    const around = [...sentenceSpans(text, start, end)].reduce((range, span) => ({ start: Math.min(range.start, span.start), end: Math.max(range.end, span.end) }), { start, end });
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

const accompanied = new RegExp(String.raw`(?:(?:accompagnat|assistit)[oa]\s+da(?:l|lla|llo)?|(?:vive|abita)\s+con(?:\s+(?:il|la|i|le))?)\s+(?:${ANY_RELATIVE.source})\s*,(?!\s*(?:affett|portat|con\b|che\b|anche\b|a sua volta\b|(?:il|la) quale\b))`, 'iu');
const visitInformant = new RegExp(String.raw`${therapyInformant.source}|\b(?:secondo\s+(?:il|la|lo)|riferit[oaie]\s+da(?:l|lla|llo)?)\s+(?:${ANY_RELATIVE.source})`, 'iu');
const otherPerson = new RegExp(String.raw`${ANY_RELATIVE.source}|\b(?:un terzo|il vicino(?!\s+al)|la vicina(?!\s+al)|vicin[oa] di casa|collega|coinquilin[oa]|familiarità|in famiglia)\b`, 'iu');

export function visitSubject(source: string, start: number, end: number) {
    const passage = clinicalSentencesAround(source, start, end);
    const speaker = visitInformant.exec(passage);
    const rest = passage.replace(accompanied, '').replace(visitInformant, '');
    const excluded = otherPerson.test(rest) || headingQualifiers(rest).family || headingQualifiers(contextHeading(source, start)).family
        || Boolean(speaker && /^(?:\s+di\b|\s+che\s+(?!(?:il|la) paziente\b)|\s+(?:sua|suo|propri[oa])\b)/iu.test(passage.slice(speaker.index + speaker[0].length)));
    const by = speaker ? 'caregiver' : /\b(?:riferisce|riferit[oa]|segnala|racconta|dice)\b/iu.test(rest) ? 'patient' : undefined;
    return { excluded, by, passage } as const;
}

const finding = String.raw`\s+(?!(?:di|che|il|la|lo|tutto|alcun\w*|conferm\w*|eviden\w*|riscontr\w*|document\w*|prov[ae]|certezz\w*)\b)\p{L}`;
const separateFinding = new RegExp('^(?:nega|senza)' + finding, 'iu');
const denial = String.raw`(?:nega|senza|nessun[oa]?|non\s+(?:riferisce|lamenta|accusa|presenta|ha(?!\s+\p{L}*(?:[aeiu]t|[lnrst]t|[es]s)[oa](?!\p{L}))))(?!\s+(?:mai|più|ancora|reazion))`;
const statement = String.raw`(?:(?:(?:il|la)\s+)?paziente|è|ha|prende|assume|usa|continua|prosegue|presenta|soffre|riferisce|risulta|sta|porta|prescrivo|richiedo|programmo|confermo)(?!\p{L})`;
export const separateDenial = new RegExp(String.raw`(?<=(?:^|[,;:.!?\n])\s*(?:(?:il|la)\s+paziente\s+)?|\se\s+)${denial}`
    + String.raw`(?=(${finding}[^,;:.!?…\n]*?)(?:$|\n|[.!?](?![\p{L}\p{N}])|(?:[,;:]\s*(?:(?:e|ma)\s+)?|\s(?:e|ma)\s+)(?:${denial}|${statement})))`, 'giu');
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
