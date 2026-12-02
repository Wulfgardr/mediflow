import type { RedactionEntityType } from './redaction-contracts';

type Range = Readonly<{ start: number; end: number }>;
type ClinicalRange = Range & { type: 'person' | 'date' | 'address' };
const disease = /(?:(?:malattia|morbo) di (?:Parkinson|Alzheimer|Crohn)|sindrome di (?:Down|Sjögren|Cushing)|ipertensione arteriosa|diabete mellito(?: tipo [12])?)/iu;
const assessment = /(?:scala|indice|test) di (Katz|Tinetti|Barthel)(?: ([0-9]{1,3})\/([0-9]{1,3}))?/iu;
const scaleMaximum: Readonly<Record<string, number>> = { katz: 6, tinetti: 28, barthel: 100 };
const eponymDiagnosis = /(?:diagnosi di|affett[oa] da) (?:Parkinson|Alzheimer|Crohn)/iu;
const medication = /(?:vitamina D3|metformina|ramipril|paracetamolo|levodopa) [0-9]{1,4}(?:[.,][0-9]{1,2})? (?:mg|mcg|UI)(?: (?:una volta|due volte|tre volte) al giorno)?/iu;
const followUp = /(?:controllo|follow-up) (?:tra|fra) ((?:[1-9][0-9]?|due|tre|quattro|sei|otto|dodici) (?:giorni|settimane|mesi))/iu;
const clauseStart = String.raw`(?:^|[;,.!?\n])[ \t]*`;
const clauseEnd = String.raw`(?=[ \t]*(?:[;,.!?\n]|$))`;
const clinicalLead = String.raw`(?:${clauseStart}|(?<=\b(?:affett[oa] da|soffre di|in terapia con|diagnosi di|diagnosi:|paziente con|valutat[oa] con))[ \t]+)`;
const clinical = new RegExp(`${clinicalLead}((?:diagnosi di |diagnosi:[ \\t]*|terapia con )?(?:${disease.source}|${eponymDiagnosis.source}|${medication.source}))${clauseEnd}`, 'giu');
const relative = new RegExp(`${clauseStart}${followUp.source}${clauseEnd}`, 'giu');
const scale = new RegExp(`${clinicalLead}(${assessment.source})${clauseEnd}`, 'giu');

export function clinicalExpressionRanges(text: string): ClinicalRange[] {
    const ranges: ClinicalRange[] = [];
    for (const [pattern, type] of [[clinical, 'person'], [relative, 'date']] as const) {
        for (const match of text.matchAll(pattern)) {
            const end = match.index + match[0].length;
            ranges.push({ type, start: end - match[1].length, end });
        }
    }
    for (const match of text.matchAll(scale)) {
        const end = match.index + match[0].length, start = end - match[1].length;
        if (!match[3]) {
            ranges.push({ type: 'person', start, end });
            continue;
        }
        const maximum = scaleMaximum[match[2].toLowerCase()];
        if (Number(match[4]) !== maximum || Number(match[3]) > maximum) continue;
        ranges.push({ type: 'person', start, end }, { type: 'address', start, end },
            { type: 'date', start: end - match[3].length - 1 - match[4].length, end });
    }
    return ranges;
}

export function insideClinicalExpression(span: Range & { type: RedactionEntityType }, ranges: readonly ClinicalRange[]): boolean {
    return ranges.some(range => range.type === span.type && range.start <= span.start && span.end <= range.end
        && (span.type !== 'address' || (range.start === span.start && range.end === span.end)));
}
