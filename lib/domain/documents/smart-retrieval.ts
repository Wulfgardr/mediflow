import { compareClinicalDatesDesc, parseClinicalDate } from '../../clinical-date';
import { compactText, normalizeComparableText, truncateWithin, uniqueBy } from './document-evidence-pack';
import { DOSE_AMOUNT, withoutThousands } from './dossier-clinical-equality';
import { normalizeDocumentInput } from './document-input-normalization';

export type EvidenceSource = Readonly<{
    sourceId: string;
    label: string;
    documentDate: unknown;
    text: string;
    body?: string;
    context?: string;
    claims?: string;
    sourcePriority?: number;
}>;

export type EvidenceCitation = Readonly<{
    sourceId: string; label: string; documentDate: string | null; quote: string; locator: Readonly<{ start: number; end: number }> | null;
}>;
export type EvidenceConflict = Readonly<{ sourceId: string; newerSourceId: string; terms: readonly string[] }>;
export type EvidenceOmission = Readonly<{ sourceId: string; reason: 'budget_exceeded' | 'stale_background' | 'duplicate_episode' }>;
export type SelectedEvidence = Readonly<{
    sourceId: string; text: string; score: number; domainTags: readonly string[]; preservedByConflict: boolean; citations: readonly EvidenceCitation[];
}>;
export type EvidenceRetrieval = Readonly<{
    selected: readonly SelectedEvidence[]; omitted: readonly EvidenceOmission[]; conflicts: readonly EvidenceConflict[]; usedChars: number; elapsedMs: number;
}>;
export type EvidenceRetrievalOptions = Readonly<{ maxChars: number; maxDocuments: number; query?: string; order?: 'relevance' | 'recency' }>;

type WeightedRules = readonly (readonly [RegExp, number])[];
type Claim = Readonly<{ term: string; aspect: 'dose' | 'state'; value: string }>;
type Profile = Readonly<{
    source: EvidenceSource; time: number; priority: number; domainTags: readonly string[]; background: boolean; score: number; claims: ReadonlyMap<string, readonly Claim[]>;
}>;

const DAY_MS = 86_400_000;
const STALE_GAP_DAYS = 14;
const STALE_PRIORITY_GAP = 20;
const EXCERPT_LINES = 4;
const DOSE = /\b\d+(?:[.,]\d+)?\s*(?:mg|mcg|ui|gtt|cp|cps|fl)\b/iu;
const NUMERIC_DATE = /\b\d{1,2}\/\d{1,2}\/\d{2,4}\b/u;
const HIGHLIGHTS = ('anamnesi esito ricovero ingresso diagnosi dimission terapia farmac domiciliar indicazioni condizion programma progetto riabilit deambul cammino '
    + 'cadut barthel tinetti nrs follow-up controllo adi assist caregiver esami laborator ecg referto quesito istolog biops vaccin frattur').split(' ');
const DOMAINS = Object.entries({
    respiratory: /\b(bpco|respirat|dispne|pneumo|polmon|torace|addens|spo2|saturaz|tosse)\w*/i,
    cardio: /\b(cardio|cuore|pression|ipertens|fibrill|ecg)\w*/i,
    anticoag_bleeding: /\b(anticoag|xarelto|warfarin|epistass|ematolog)\w*/i,
    diabetes_renal: /\b(diabet|glicem|insulin|hba1c|creatinin|renale|nefro)\w*/i,
    ortho_rehab: /\b(ortoped|frattur|femor|deambul|riabilit|fkt|cammino|mobilit|anca)\w*/i,
    care_setting: /\b(adi|domiciliar|caregiver|assistenza|rsa)\w*/i,
});
const BACKGROUND = /\b(stabile|annuale|cronico|senza urgenz|follow[- ]?up annuale|monitoraggio annuale|senza novita|nessuna novita)\b/i;
const CONTEXT_PRIORITY: WeightedRules = [
    [/\b(follow[- ]?up|controll\w*|rivalut\w*|programma\w*|da ripetere|da effettuare|visita\w*|fkt|riabilit\w*)\b/i, 60],
    [/\b(deambul\w*|cammino|cadut\w*|ausilio|ausili|barthel|tinetti|mobilit\w*|adi|domiciliar\w*|caregiver|assistenza)\b/i, 35],
    [/\b(dimission\w*|pronto soccorso|\bps\b|ricover\w*|post[- ]?dimission\w*)\b/i, 20],
    [/\b(sospend\w*|interrott\w*|stop|peggior\w*|anomali|rivalutare)\b/i, 12],
];
const NOVELTY: WeightedRules = [
    [/\b(fkt|indicazioni|follow\w*|controll\w*|adi|programma\w*|progetto|riabilit\w*)\b/i, 60],
    [/\b(deambul|cammino|cadut|barthel|tinetti|nrs)\w*/i, 25],
    [DOSE, -20],
];
const INACTIVE = /(?<!\p{L})(?:sospes|sospend|interrott|interromp|stop(?!\p{L})|smess|conclus|risolt|guarit|remission|esclus|esclud|negat|assen|nessun|non(?!\p{L})|mai(?!\p{L})|controindicat|allergi|intolleran)/iu;
const CLAIM_BREAK = /[;|\n]|[.](?!\d)/u;
const DOSED_TERM = new RegExp(String.raw`((?:\p{L}[\p{L}-]+[.,]?(?:\s*:\s*|\s+a\s+|\s+)){1,3})(${DOSE_AMOUNT})\s*(mcg|mg|ug|µg|μg|g|ml|ui|gtt|cp)(?!\p{L})(?!\/(?:ml|l|dl|kg|m2|h|min)\b)`, 'giu');
const GENERIC = new RegExp('^(?:pazient|terapi|farmac|controll[ioae]|visit|document|refert|diagnos|problem|sintes|estratt|indicaz|dimission|ricover|follow|esam(?:[ei]$|in)|cur(?:[ae]$|a[nt])|compress|capsul|'
    + 'giorn|mattin|sera(?:$|l[ei]$)|volt[ae]$|settiman|mes[ei]$|ann(?:[oi]$|ua)|dopo$|prim(?:[oaie]$|ari)|ogni$|dos[ei]$|dosagg|stabil|cronic|attiv|attual|storic|inferit|program|pianific|chiarir|definit|sospe|sospend|interr|stop|'
    + 'smess|risolt|guarit|esclu|negat|assen|nessun|continu|prosegu|mantien|assum|prend|riferi|aument|ridott|ridur|iniz|avvi|valut|rivalut|urgen|novita|rilevant|clinic|'
    + '[dn][ae]ll[aeo]?$|sull[aeo]?$|all[aeo]$|allegat|come$|sono$|stat[oaie]$|sinistr|destr[aeio]$|presen|recent|lieve$|sintetic|senza$|anche$|ancora$|press[oi]$)', 'u');
const MILLIGRAMS: Readonly<Record<string, number>> = { g: 1000, mg: 1, mcg: 0.001, ug: 0.001, 'µg': 0.001, 'μg': 0.001 };

const timeOf = (value: unknown) => parseClinicalDate(value)?.getTime() ?? Number.NEGATIVE_INFINITY;
const weigh = (rules: WeightedRules, value: string) => rules.reduce((total, [pattern, weight]) => total + Number(pattern.test(value)) * weight, 0);
const termsOf = (value: string) => normalizeComparableText(value).split(' ').filter(term => /^\p{L}{4,}$/u.test(term) && !GENERIC.test(term));
export const evidenceNovelty = (line: string) => Math.max(0, 80 - line.length) + weigh(NOVELTY, line);

function doseKey(amount: string, unit: string): string {
    const value = Number(withoutThousands(amount.replace(/\s/gu, '')).replace(',', '.')), factor = MILLIGRAMS[unit];
    return factor ? `${Number((value * factor).toPrecision(9))} mg` : `${value} ${unit}`;
}

function clinicalClaims(text: string): ReadonlyMap<string, readonly Claim[]> {
    return Map.groupBy(text.split(CLAIM_BREAK).flatMap((sentence): Claim[] => [
        ...termsOf(sentence).map((term): Claim => ({ term, aspect: 'state', value: String(INACTIVE.test(sentence)) })),
        ...[...sentence.matchAll(DOSED_TERM)].flatMap(([, words = '', amount = '', unit = '']) => termsOf(words)
            .map((term): Claim => ({ term, aspect: 'dose', value: doseKey(amount, unit.toLowerCase()) }))),
    ]), claim => claim.term);
}

function conflictingTerms(older: Profile, newer: Profile): string[] {
    return [...older.claims].filter(([term, claims]) => claims.some(({ aspect, value }) => {
        const stated = (newer.claims.get(term) ?? []).filter(claim => claim.aspect === aspect);
        return stated.length > 0 && !stated.some(claim => claim.value === value);
    })).map(([term]) => term);
}

function profileOf(source: EvidenceSource, query: readonly string[], newest: number): Profile {
    const { label, text, context = `${label} ${text}`, claims = text, sourcePriority = 50 } = source, comparable = normalizeComparableText(context);
    const time = timeOf(source.documentDate), priority = weigh(CONTEXT_PRIORITY, context), freshness = Math.max(0, 40 - (newest - time) / DAY_MS / 30);
    return {
        source, time, priority, background: BACKGROUND.test(comparable), claims: clinicalClaims(claims),
        domainTags: DOMAINS.filter(([, pattern]) => pattern.test(comparable)).map(([tag]) => tag),
        score: Math.round(priority + sourcePriority / 2 + freshness + query.filter(term => comparable.includes(term)).length * 60),
    };
}

function isStale(candidate: Profile, selected: Profile): boolean {
    return candidate.domainTags.some(tag => selected.domainTags.includes(tag))
        && Number.isFinite(candidate.time) && selected.time - candidate.time >= STALE_GAP_DAYS * DAY_MS
        && (candidate.background || selected.priority >= candidate.priority + STALE_PRIORITY_GAP);
}

function citationsOf({ sourceId, label, documentDate, text, body = text }: EvidenceSource): EvidenceCitation[] {
    const isoDate = parseClinicalDate(documentDate)?.toISOString() ?? null;
    return text.split(' | ').map(part => part.replace(/\.{3}$/u, '').trim()).filter(Boolean).map(quote => {
        const start = body.indexOf(quote);
        return { sourceId, label, documentDate: isoDate, quote, locator: start < 0 ? null : { start, end: start + quote.length } };
    });
}

const byRecency = (left: Profile, right: Profile) => compareClinicalDatesDesc(left.source.documentDate, right.source.documentDate)
    || right.priority - left.priority || left.source.text.localeCompare(right.source.text, 'it') || left.source.sourceId.localeCompare(right.source.sourceId, 'it');
const byRelevance = (left: Profile, right: Profile) => Number(left.background) - Number(right.background) || right.score - left.score;

const ORDERS = { recency: byRecency, relevance: byRelevance };

export function retrieveEvidence(sources: readonly EvidenceSource[], options: EvidenceRetrievalOptions): EvidenceRetrieval {
    const started = performance.now(), { query = '', order = 'relevance', maxChars, maxDocuments } = options, queryTerms = termsOf(query);
    const newest = sources.reduce((latest, source) => Math.max(latest, timeOf(source.documentDate)), 0);
    const recent = sources.map(source => profileOf(source, queryTerms, newest)).sort(byRecency);
    const conflicts = recent.flatMap((older, index) => recent.slice(0, index).map((newer): EvidenceConflict => (
        { sourceId: older.source.sourceId, newerSourceId: newer.source.sourceId, terms: conflictingTerms(older, newer) })))
        .filter(({ terms }) => terms.length);
    const conflicting = new Set(conflicts.map(conflict => conflict.sourceId));
    const kept: Profile[] = [], selected: SelectedEvidence[] = [], omitted: EvidenceOmission[] = [], seen = new Set<string>();
    let usedChars = 0;
    for (const profile of recent.toSorted(ORDERS[order])) {
        const { source: { sourceId, text }, score, domainTags } = profile, key = text.toLowerCase();
        const stale = kept.some(other => isStale(profile, other)), preservedByConflict = stale && conflicting.has(sourceId);
        const fits = maxChars > 0 && maxDocuments > 0 && selected.length < maxDocuments && usedChars + text.length <= maxChars;
        const reason = seen.has(key) ? 'duplicate_episode' : stale && !preservedByConflict ? 'stale_background' : fits ? null : 'budget_exceeded';
        if (reason) { omitted.push({ sourceId, reason }); continue; }
        seen.add(key);
        kept.push(profile);
        selected.push({ sourceId, text, score, domainTags, preservedByConflict, citations: citationsOf(profile.source) });
        usedChars += text.length;
    }
    return { selected, omitted, conflicts, usedChars, elapsedMs: performance.now() - started };
}

function isGenericHeading(line: string): boolean {
    const normalized = line.toLowerCase();
    return !DOSE.test(line) && !NUMERIC_DATE.test(line) && normalized.split(/\s+/u).length <= 5 && HIGHLIGHTS.some(keyword => normalized.includes(keyword));
}

export function documentExcerpt(value: string, maxChars: number): string {
    if (!Number.isFinite(maxChars) || maxChars <= 0) return '';
    const ranked = normalizeDocumentInput(value).normalizedText.split(/[\r\n]+/u).map(line => compactText(line, 160))
        .filter(line => line.length >= 12 && !isGenericHeading(line))
        .map((line, index) => ({
            line, index, key: line.toLowerCase(),
            score: Math.min(line.length, 90) + HIGHLIGHTS.filter(keyword => line.toLowerCase().includes(keyword)).length * 18 + Number(DOSE.test(line)) * 10 + Number(NUMERIC_DATE.test(line)) * 4,
        }))
        .sort((left, right) => right.score - left.score || left.index - right.index);
    const picked: typeof ranked = [];
    let total = -3;
    for (const item of uniqueBy(ranked, ({ key }) => key)) {
        const line = !picked.length && item.line.length > maxChars ? truncateWithin(item.line, maxChars) : item.line;
        const next = total + 3 + line.length;
        if (picked.length < EXCERPT_LINES && next <= maxChars) {
            picked.push({ ...item, line });
            total = next;
        }
    }
    return picked.sort((left, right) => left.index - right.index).map(item => item.line).join(' | ');
}
