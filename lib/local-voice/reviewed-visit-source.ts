import { admitsFact, fact, type CatalogContains, type VisitSegment } from '../desktop-chat/release-contract';

export type KnownDrug = Readonly<{ atc: string; names: readonly string[] }>;
export type ReviewedVisitSource = Readonly<{ candidates: VisitSegment[]; unrepresented: boolean }>;

export const MAX_VOICE_CANDIDATES = 32;
const MAX_TEXT = 64_000;
const NUMBER_WORDS: Record<string, number> = {
    un: 1, uno: 1, una: 1, due: 2, tre: 3, quattro: 4, cinque: 5, sei: 6, sette: 7, otto: 8, nove: 9, dieci: 10,
    dodici: 12, quindici: 15, venti: 20, venticinque: 25, trenta: 30, quaranta: 40, cinquanta: 50, cento: 100,
    duecento: 200, cinquecento: 500, mille: 1000,
};
const UNIT_WORDS: Record<string, 'mg' | 'g' | 'ug' | 'mL' | '[iU]'> = {
    mg: 'mg', milligrammi: 'mg', milligrammo: 'mg', g: 'g', grammi: 'g', grammo: 'g', mcg: 'ug', ug: 'ug', 'µg': 'ug', 'μg': 'ug',
    microgrammi: 'ug', microgrammo: 'ug', ml: 'mL', millilitri: 'mL', millilitro: 'mL', ui: '[iU]', unità: '[iU]',
};
const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const UNITS = Object.fromEntries(Object.entries(UNIT_WORDS).map(([word, unit]) => [fold(word), unit]));
const AMOUNT = String.raw`(\d{1,5}(?:[.,]\d{1,3})?|${Object.keys(NUMBER_WORDS).join('|')})`;
const DOSE = new RegExp(String.raw`(?<![\p{L}\d])${AMOUNT}\s*(${Object.keys(UNITS).join('|')})(?![\p{L}\d])`, 'gu');
const DOSE_AFTER_NAME = /^\s*,?\s*(?:(?:da|di|a|alla dose di|al dosaggio di)\s+)?$/u;
const CORRECTION = /^\s*,?\s*(?:(?:anzi|no|cioe|pardon|scusa|scusi|correggo|volevo dire)\s*,?\s*)+$/u;
const STOPPED = /(?<![\p{L}])(sospes|sospend|interromp|interrott|smess|smett)/iu;
const CLAUSE_BREAK = /[,:]|\s(?:e|ed|ma|mentre|pero|invece|poi)\s/gu;
const COORDINATION = /^\s(?:e|ed)\s$/u;
const CONTINUED = /(?<![\p{L}])(continu|prosegu|mantien|manten|conferm|prend|assum|rest|riman)/u;
const REACTION = /(?<![\p{L}])(?:allergi|ipersensibil|intolleran|anafilass|reazion|avvers|effett[oi]\s+(?:collateral|indesiderat)|nause|vomit|orticari|rash|prurit|eritem|esantem|eruzion|angioedem|edem|broncospasm|tosse|diarre|non\s+(?:l[oaie]\s+)?(?:toller|sopport)|dovut|causat|provocat|indott|scatenat)/u;
const COLLECTIVE = /(?<![\p{L}])(?:li|le|entramb[ei]|tutt[ie]|ambedue|sospes[ie]|interrott[ie]|smess[ie])(?![\p{L}])/u;
const MEASURES: { pattern: RegExp; facts: (values: number[]) => { loinc: '8480-6' | '8462-4' | '8867-4' | '59408-5' | '8310-5' | '29463-7'; value: number; unit: 'mm[Hg]' | '/min' | '%' | 'Cel' | 'kg' }[] }[] = [
    { pattern: /(?<![\p{L}])(?:pressione|PA)(?![\p{L}])[^\d]{0,24}?(\d{2,3})\s*(?:su|\/)\s*(\d{2,3})(?!\d)/giu,
        facts: ([systolic, diastolic]) => [{ loinc: '8480-6', value: systolic, unit: 'mm[Hg]' }, { loinc: '8462-4', value: diastolic, unit: 'mm[Hg]' }] },
    { pattern: /(?<![\p{L}])(?:frequenza|battiti|polso)(?![\p{L}])[^\d]{0,24}?(\d{2,3})(?![\d.,])/giu,
        facts: ([value]) => [{ loinc: '8867-4', value, unit: '/min' }] },
    { pattern: /(?<![\p{L}])saturazione(?![\p{L}])[^\d]{0,24}?(\d{2,3})(?![\d.,])/giu,
        facts: ([value]) => [{ loinc: '59408-5', value, unit: '%' }] },
    { pattern: /(?<![\p{L}])(?:temperatura|febbre)(?![\p{L}])[^\d]{0,24}?(\d{2}(?:[.,]\d)?)(?!\d)/giu,
        facts: ([value]) => [{ loinc: '8310-5', value, unit: 'Cel' }] },
    { pattern: /(?<![\p{L}])peso(?![\p{L}])[^\d]{0,24}?(\d{2,3}(?:[.,]\d{1,3})?)\s*(?:kg|chili|chilogrammi)(?![\p{L}])/giu,
        facts: ([value]) => [{ loinc: '29463-7', value, unit: 'kg' }] },
];

const amount = (value: string) => NUMBER_WORDS[value.toLowerCase()] ?? Number(value.replace(',', '.'));
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function sentencesOf(text: string) {
    return text.normalize('NFC').split(/\n+/u)
        .map(line => line.replace(/^\s*(?:Medico|Paziente):\s*/u, ''))
        .flatMap(line => line.split(/(?<!\d)[.!?;]+|[.!?;]+(?!\d)/u))
        .map(sentence => sentence.trim()).filter(Boolean);
}

function namePattern(names: readonly string[]) {
    const words = names.map(name => fold(name.trim())).filter(name => name.length >= 3).map(escape);
    return words.length ? new RegExp(String.raw`(?<![\p{L}\d])(?:${words.join('|')})(?![\p{L}\d])`, 'gu') : null;
}

function dosedChain(folded: string, after: number, doses: RegExpMatchArray[]) {
    let next = doses.findIndex(dose => dose.index! >= after);
    if (next < 0 || !DOSE_AFTER_NAME.test(folded.slice(after, doses[next].index))) return [];
    const chain = [next];
    while (++next < doses.length) {
        const previous = doses[next - 1];
        if (!CORRECTION.test(folded.slice(previous.index! + previous[0].length, doses[next].index))) break;
        chain.push(next);
    }
    return chain;
}

function clausesOf(folded: string) {
    const breaks = [...folded.matchAll(CLAUSE_BREAK)];
    const starts = [0, ...breaks.map(match => match.index! + match[0].length)];
    return starts.map((start, index) => ({ start, text: folded.slice(start, starts[index + 1] ?? folded.length),
        coordinated: index > 0 && COORDINATION.test(breaks[index - 1][0]) }));
}

function stoppingOf(folded: string, mentionEnds: number[], dosed: boolean) {
    const clauses = clausesOf(folded);
    const clauseAt = (offset: number) => clauses.findLastIndex(clause => clause.start <= offset);
    const own = new Set(mentionEnds.map(end => clauseAt(end - 1)));
    const stops = clauses.flatMap((clause, index) => STOPPED.test(clause.text) ? [index] : []);
    if (!stops.length) return { status: 'active' as const, foreign: false };
    if (stops.some(index => own.has(index))) return { status: 'stopped' as const, foreign: stops.some(index => !own.has(index)) };
    const continued = [...own].some(index => CONTINUED.test(clauses[index].text));
    const first = Math.min(...own);
    const shared = stops.some(index => index < first ? !continued : !(continued || dosed) || COLLECTIVE.test(clauses[index].text));
    return { status: shared ? null : 'active' as const, foreign: true };
}

function therapiesIn(sentence: string, drugs: readonly KnownDrug[]) {
    const folded = fold(sentence);
    const doses = [...folded.matchAll(DOSE)];
    const clauses = clausesOf(folded);
    const reactions = new Set(clauses.flatMap((clause, index) => REACTION.test(clause.text) ? [index] : []));
    const groups = clauses.reduce<number[]>((ids, clause, index) => [...ids, clause.coordinated ? ids[index - 1] : index], []);
    const reactionGroups = new Set([...reactions].map(index => groups[index]));
    const firstReaction = Math.min(...reactions);
    const takenDespiteReaction = (end: number) => {
        const index = clauses.findLastIndex(clause => clause.start <= end - 1);
        return !reactionGroups.has(groups[index]) && (CONTINUED.test(clauses[index].text)
            || (index < firstReaction && dosedChain(folded, end, doses).length > 0));
    };
    const mentions = drugs.flatMap(drug => [...folded.matchAll(namePattern(drug.names) ?? /(?!)/gu)]
        .map(match => ({ atc: drug.atc, end: match.index! + match[0].length })))
        .filter(mention => !reactions.size || takenDespiteReaction(mention.end));
    const atcs = new Set(mentions.map(mention => mention.atc));
    if (atcs.size !== 1) return atcs.size ? null : { facts: [], partial: reactions.size > 0 };
    const chains = mentions.map(mention => dosedChain(folded, mention.end, doses)).filter(chain => chain.length);
    const finals = new Set(chains.map(chain => chain.at(-1)!));
    if (finals.size > 1) return null;
    const attached = new Set(chains.flat());
    const last = finals.size ? doses[[...finals][0]] : null;
    const dose = last ? amount(last[1]) : null;
    const valid = dose !== null && Number.isFinite(dose) && dose > 0;
    const { status, foreign } = stoppingOf(folded, mentions.map(mention => mention.end), finals.size > 0);
    return { partial: reactions.size > 0 || foreign || doses.some((_, index) => !attached.has(index)),
        facts: status === null ? [] : [{ kind: 'therapy' as const, atc: [...atcs][0], status,
            dose: valid ? dose : null, unit: valid ? UNITS[last![2]] : null }] };
}

function measuresIn(sentence: string) {
    return MEASURES.flatMap(({ pattern, facts }) => [...sentence.matchAll(pattern)]
        .flatMap(match => facts(match.slice(1).map(value => Number(value.replace(',', '.'))))
            .map(item => ({ kind: 'measurement' as const, ...item }))));
}

export function reviewedVisitSource(text: string, drugs: readonly KnownDrug[], contains: CatalogContains, dayOffset = 0): ReviewedVisitSource {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) return { candidates: [], unrepresented: true };
    const candidates: VisitSegment[] = [];
    let unrepresented = false;
    for (const sentence of sentencesOf(text)) {
        const therapies = therapiesIn(sentence, drugs);
        const found = [...therapies?.facts ?? [], ...measuresIn(sentence)].flatMap(value => {
            const parsed = fact.safeParse(value);
            return parsed.success && admitsFact(parsed.data, 'recorded_visit', contains) ? [parsed.data] : [];
        });
        if (therapies === null || !found.length) { unrepresented = true; continue; }
        if (therapies.partial) unrepresented = true;
        for (const value of found) {
            if (candidates.length >= MAX_VOICE_CANDIDATES) { unrepresented = true; break; }
            candidates.push({ kind: 'candidate', dayOffset, value });
        }
    }
    return { candidates, unrepresented };
}
