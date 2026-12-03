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
const UNITS: Record<string, 'mg' | 'g' | 'ug' | 'mL' | '[iU]'> = {
    mg: 'mg', milligrammi: 'mg', milligrammo: 'mg', g: 'g', grammi: 'g', grammo: 'g', mcg: 'ug', ug: 'ug', 'µg': 'ug',
    microgrammi: 'ug', microgrammo: 'ug', ml: 'mL', millilitri: 'mL', millilitro: 'mL', ui: '[iU]', unità: '[iU]',
};
const AMOUNT = String.raw`(\d{1,5}(?:[.,]\d{1,3})?|${Object.keys(NUMBER_WORDS).join('|')})`;
const DOSE = new RegExp(String.raw`(?<![\p{L}\d])${AMOUNT}\s*(${Object.keys(UNITS).join('|')})(?![\p{L}\d])`, 'giu');
const STOPPED = /(?<![\p{L}])(sospes|sospend|interromp|interrott|smess|smett)/iu;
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

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const amount = (value: string) => NUMBER_WORDS[value.toLowerCase()] ?? Number(value.replace(',', '.'));
const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');

function sentencesOf(text: string) {
    return text.normalize('NFC').split(/\n+/u)
        .map(line => line.replace(/^\s*(?:Medico|Paziente):\s*/u, ''))
        .flatMap(line => line.split(/(?<!\d)[.!?;]+|[.!?;]+(?!\d)/u))
        .map(sentence => sentence.trim()).filter(Boolean);
}

function therapiesIn(sentence: string, drugs: readonly KnownDrug[]) {
    const folded = fold(sentence);
    const named = drugs.filter(drug => drug.names.some(name => name.trim().length >= 3
        && new RegExp(String.raw`(?<![\p{L}\d])${escape(fold(name.trim()))}(?![\p{L}\d])`, 'u').test(folded)));
    if (named.length !== 1) return named.length ? null : [];
    const doses = [...sentence.matchAll(DOSE)];
    const last = doses.at(-1);
    const dose = last ? amount(last[1]) : null;
    const unit = last ? UNITS[last[2].toLowerCase()] : null;
    return [{ kind: 'therapy' as const, atc: named[0].atc, status: STOPPED.test(folded) ? 'stopped' as const : 'active' as const,
        dose: dose !== null && Number.isFinite(dose) && dose > 0 ? dose : null, unit: dose !== null && dose > 0 ? unit : null }];
}

function measuresIn(sentence: string) {
    return MEASURES.flatMap(({ pattern, facts }) => [...sentence.matchAll(pattern)]
        .flatMap(match => facts(match.slice(1).map(value => Number(value.replace(',', '.'))))
            .map(item => ({ kind: 'measurement' as const, ...item }))));
}

export function reviewedVisitSource(text: string, drugs: readonly KnownDrug[], contains: CatalogContains): ReviewedVisitSource {
    if (typeof text !== 'string' || !text.trim() || text.length > MAX_TEXT) return { candidates: [], unrepresented: true };
    const candidates: VisitSegment[] = [];
    let unrepresented = false;
    for (const sentence of sentencesOf(text)) {
        const therapies = therapiesIn(sentence, drugs);
        const found = [...therapies ?? [], ...measuresIn(sentence)].flatMap(value => {
            const parsed = fact.safeParse(value);
            return parsed.success && admitsFact(parsed.data, 'recorded_visit', contains) ? [parsed.data] : [];
        });
        if (therapies === null || !found.length) { unrepresented = true; continue; }
        for (const value of found) {
            if (candidates.length >= MAX_VOICE_CANDIDATES) { unrepresented = true; break; }
            candidates.push({ kind: 'candidate', dayOffset: 0, value });
        }
    }
    return { candidates, unrepresented };
}
