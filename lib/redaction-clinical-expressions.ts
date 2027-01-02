import type { RedactionEntityType } from './redaction-contracts';

type Range = Readonly<{ start: number; end: number }>;
type ClinicalRange = Range & { type: 'person' | 'date' | 'address' };
const eponyms: readonly (readonly [head: string, names: string, englishNoun: string])[] = [
    ['malattia|morbo', 'Parkinson|Alzheimer|Crohn|Addison|Paget|Wilson|Kawasaki|Behçet|Behcet|Dupuytren|Hodgkin|Basedow|Graves|Huntington|Ménière|Meniere', 'disease'],
    ['sindrome', 'Down|Sjögren|Sjogren|Cushing|Brugada|Ménière|Meniere|Gilbert|Marfan|Guillain[- ]Barré|Guillain[- ]Barre|Behçet|Behcet|Takotsubo|Wolff-Parkinson-White|Raynaud', 'syndrome'],
    ['tiroidite', 'Hashimoto', 'thyroiditis'], ['linfoma', 'Hodgkin', 'lymphoma'], ['fenomeno', 'Raynaud', 'phenomenon'],
    ['esofago', 'Barrett', 'esophagus|oesophagus'], ['paralisi', 'Bell', 'palsy'], ['contrattura', 'Dupuytren', 'contracture'],
];
const spellings = (words: string) => [words, words.toLowerCase(), words.toUpperCase(), words.replace(/(?<!\p{L})\p{L}/gu, letter => letter.toUpperCase())].join('|');
const modifier = String.raw`(?:\s+(?:ileale|ileocolic[oa]|colic[oa]|perianale|stenosante|fistolizzante|attiv[oa]|bilaterale|cronic[oa]|acut[oa]|recidivante|giovanile|idiopatic[oa]|(?:in\s+)?(?:stadio|fase)\s+(?:iniziale|precoce|intermedi[oa]|moderat[oa]|avanzat[oa]|terminale|[IV]{1,3}|[0-5])|in\s+remissione|(?:di\s+)?tipo\s+(?:[1-3]|I{1,3}))(?![\p{L}\p{N}]))*`;
const eponym = new RegExp(String.raw`(?<![\p{L}\p{N}])(?:${eponyms.flatMap(([head, names, noun]) => [
    String.raw`(?:(?:${spellings('diagnosi')})(?:\s+(?:di|DI)|:)\s*)?(?:${spellings(head)})\s+(?:di\s+|DI\s+|non[\s-]+)(?:${spellings(names)})(?![\p{L}\p{N}]|['’-]\p{L})${modifier}`,
    String.raw`(?:${spellings(names)})(?:['’]?[sS])?\s+(?:${spellings(noun)})(?![\p{L}\p{N}])`,
]).join('|')})`, 'gu');
const disease = /(?:ipertensione arteriosa|diabete mellito(?: tipo [12])?)/iu;
const assessment = /(?:scala|indice|test) di (Katz|Tinetti|Barthel)(?: ([0-9]{1,3})\/([0-9]{1,3}))?/iu;
const scaleMaximum: Readonly<Record<string, number>> = { katz: 6, tinetti: 28, barthel: 100 };
const eponymDiagnosis = String.raw`(?:diagnosi di|affett[oa] da) (?:Parkinson|Alzheimer|Crohn)${modifier}`;
const medication = /(?:vitamina D3|metformina|ramipril|paracetamolo|levodopa) [0-9]{1,4}(?:[.,][0-9]{1,2})? (?:mg|mcg|UI)(?: (?:una volta|due volte|tre volte) al giorno)?/iu;
const amount = String.raw`(?:\d{1,3}|un[oa']?|due|tre|quattro|cinque|sei|sette|otto|nove|dieci|dodici|quindici|venti|trenta|alcun[ie]|poch[ie]|qualche|divers[ie]|a|one|two|three|four|five|six|seven|eight|nine|ten|twelve|several|few)`;
const relative = new RegExp(String.raw`(?<![\p{L}\p{N}])(?<!(?:\bborn|nat[oaie])\s+)((?:da|per|tra|fra|ogni|entro|dopo|for|since|every|within|in|after|nell[ei]\s+ultim[ei]|negli\s+ultimi)\s+(?:(?:circa|almeno|oltre|about)\s+)?${amount}(?:\s*(?:[-–]|o|a|or|to)\s*${amount})?\s+(?:or[ae]|giorn[oi]|settiman[ae]|mes[ei]|ann[oi]|hours?|days?|weeks?|months?|years?))(?![\p{L}\p{N}]|\s+(?:di\s+(?:vita|età)|of\s+(?:age|life)|old))`, 'giu');
const clauseStart = String.raw`(?:^|[;,.!?\n])[ \t]*`;
const clauseEnd = String.raw`(?=[ \t]*(?:[;,.!?\n]|$))`;
const clinicalLead = String.raw`(?:${clauseStart}|(?<=\b(?:affett[oa] da|soffre di|in terapia con|diagnosi di|diagnosi:|paziente con|valutat[oa] con))[ \t]+)`;
const clinical = new RegExp(`${clinicalLead}((?:diagnosi di |diagnosi:[ \\t]*|terapia con )?(?:${disease.source}|${eponymDiagnosis}|${medication.source}))${clauseEnd}`, 'giu');
const scale = new RegExp(`${clinicalLead}(${assessment.source})${clauseEnd}`, 'giu');

export function clinicalExpressionRanges(text: string): ClinicalRange[] {
    const ranges: ClinicalRange[] = [];
    for (const [pattern, type] of [[clinical, 'person'], [eponym, 'person'], [relative, 'date']] as const) {
        for (const match of text.matchAll(pattern)) {
            const end = match.index + match[0].length;
            ranges.push({ type, start: end - (match[1] ?? match[0]).length, end });
        }
    }
    for (const match of text.matchAll(scale)) {
        const [whole, expression = '', name = '', score, total] = match;
        const end = match.index + whole.length, start = end - expression.length;
        const maximum = Number(scaleMaximum[name.toLowerCase()]);
        if (!score || !total) ranges.push({ type: 'person', start, end });
        else if (Number(total) === maximum && Number(score) <= maximum) {
            ranges.push({ type: 'person', start, end }, { type: 'address', start, end }, { type: 'date', start: end - score.length - 1 - total.length, end });
        }
    }
    return ranges;
}

export function insideClinicalExpression(span: Range & { type: RedactionEntityType }, ranges: readonly ClinicalRange[]): boolean {
    return ranges.some(range => range.type === span.type && range.start <= span.start && span.end <= range.end
        && (span.type !== 'address' || (range.start === span.start && range.end === span.end)));
}
