import { isTherapyTransitionAllowed } from '../../clinical-status-transitions';
import { clinicalSentenceRange, labelSource, therapyInformant, visitSubject } from './clinical-context-lexicon';
import { clinicalDay, normalizeDosage, sameDay, sameDrug } from './dossier-clinical-equality';
import { AGENT_DOSAGE_NOT_STATED } from '../../agent-visit-review-labels';
import { parseTherapyStatus } from '../../status-normalization';

export function therapyEvidence(passage: string, suspended: boolean, note = false) {
    const reportSource = therapyInformant.test(passage) ? 'caregiver'
        : /\b(?:medico|curante|confermo)\b/iu.test(passage) ? 'clinician'
        : /\b(?:riferisce|riferito dal paziente|assumo|prendo)\b/iu.test(passage) ? 'patient' : note ? 'clinician' : 'document';
    const conditional = /\b(?:se|qualora|eventualmente|consigli\w*|in caso|in ps|pronto soccorso|somministrat\w*|da sospendere|dovrebbe|domani|forse|potrebbe)\b/iu.test(passage);
    const taking = /\b(?:assum[eo]|prend[eo]|sta prendendo|in cura con|continua|in trattamento con|usa|ha iniziato|riferisce di assumere|riferisce assunzione|assunzione in corso|risulta in uso|sta assumendo|prosegue|in terapia|terapia domiciliare)\b/iu.test(passage);
    const status = conditional ? '' : suspended ? 'suspended' : taking ? 'active' : '';
    return { status, reportSource, conditional };
}

const spokenDose = String.raw`\d+(?:[.,]\d+)?\s*(?:mg|mcg|[µμ]?g|ml|ui|unità|milligramm[oi]|microgrammi|gramm[oi])`;
const spokenTiming = String.raw`(?:al\s+(?:mattino|giorno|dì)|(?:al)?la\s+(?:mattina|sera)|a\s+(?:colazione|pranzo|cena)|(?:una|due|tre|quattro|\d)\s+volt[ae]\s+al\s+(?:giorno|dì)|ogni\s+(?:giorno|mattina|sera|\d{1,2}\s+ore))`;
const elapsed = String.raw`(?:da\s+(?:ieri|tempo|(?:un|una|due|tre|quattro|cinque|sei|qualche|\d+)\s+(?:giorn[oi]|settiman[ae]|mes[ei]|ann[oi]))|dal(?:la\s+settimana|\s+mese|l['’]anno)\s+scors[oa])`;
const noLonger = String.raw`non\s+(?:l[oa]\s+)?(?:prende|assume)\s+più`, sentenceEnd = String.raw`\s*[.!]?\s*$`;

export function dictatedTherapy(kind: string, fileName: string, { drugName = '' }: Readonly<Record<string, string>>, text: string, start: number, end: number): string {
    const name = drugName.trim();
    if (kind !== 'therapy' || !/^trascrizione-visita\.pdf$/iu.test(fileName) || !/^\p{L}{4,}(?:[ /-]\p{L}{4,})*$/u.test(name)) return text;
    const lines = text.replace(/(?<!Data\s+visita:\s+[\d/-]+[^\S\n]*)\r?\n(?![^\S\n]*\r?\n)/giu, line => ' '.repeat(line.length));
    const span = clinicalSentenceRange(lines, start, end), said = text.slice(span.start, span.end);
    const drug = String.raw`(?:(?:il|lo|la)\s+|l['’]\s*)?${labelSource(name)}`, ended = String.raw`(?:\s+${elapsed})?${sentenceEnd}`;
    const read = said
        .replace(new RegExp(String.raw`(?<=^\s*(?:(?:assume|prende|prosegue|continua|inizia|terapia\s*:)\s+)?${drug}\s*),(?=\s+${spokenDose}(?:\s+${spokenTiming})?${sentenceEnd})`, 'iu'), ' ')
        .replace(new RegExp(String.raw`(?<=^\s*)${noLonger}(?=\s+${drug}(?:\s+${spokenDose})?${ended})|(?<=^\s*${drug}(?:\s+${spokenDose})?\s+)${noLonger}(?=${ended})`, 'iu'), cue => 'stop'.padEnd(cue.length));
    const before = Math.max(0, lines.slice(0, span.start).trimEnd().length - 1), after = lines.length - lines.slice(span.end).trimStart().length + 1;
    return read === said || visitSubject(lines, before, after).excluded ? text : text.slice(0, span.start) + read + text.slice(span.end);
}

type Medicine = { drugName?: string | null | undefined; activePrinciple?: string | null | undefined; dosage?: string | null | undefined; status?: string | null | undefined };
export type TherapyRow = Medicine & { id: string; drugName: string; startDate?: unknown; version?: number | undefined };

const phrase = (list: string) => new RegExp(String.raw`(?:(?<![\p{L}\d./+-])(?:${list})|/(?:die|d[iì]|giorno|sett(?:imana)?|mese))(?![\p{L}\d])`, 'gu');
const frequency = phrase(String.raw`x ?\d+(?:/die|volte)?|(?:\d+|una |due |tre )(?:/die|volt[ae])|\d+min(?:uti)?|(?:ogni|per) \d+(?:h|ore|gg|giorni|settimane|mesi)|(?:ore|alle|h) ?[\d.:]+(?:(?: ?e (?:alle )?|-)[\d.:]+)*|bid|die|d[iì]|giorn[oi]|sett(?:imana)?|mese|(?:lun|mart|mercol|giov)ed[iì]|venerd[iì]|sabato|domenica|mattin[ao]|mezzogiorno|pomeriggio|sera|notte|colazione|pranzo|cena|past[oi]|stomaco|vuoto|pieno|digiuno|dormire|coricarsi|bisogno|alterni|per (?:os|via orale)|os|sc|im|ev|prima|dopo|ogni|al?|ai|alla|alle|la|il|i|dei|di|del|e`);
const oneUnit = phrase(String.raw`(?:(?:1|una?) ?)?(?:cp[rs]?|compress[ae]|capsul[ae]|bustin[ae]|fial[ae]|fl|pastigli[ae]|cerott[oi])\.?(?: da)?`);
const without = (dosage: string, words: RegExp) => dosage.replace(words, ' ').replace(/[\s,;()]+/gu, ' ').trim();
const writtenDosage = (dosage?: string | null) => dosage === AGENT_DOSAGE_NOT_STATED ? '' : normalizeDosage(dosage);
const packStrength = (name?: string | null) => normalizeDosage(name).match(/(?<![^\s(])\d[\d./]*(?:mg|mcg|g|ml|ui|u|unità)(?:\/[^\s,;()]+)?(?! ?\+|[\p{L}\d])/u)?.[0];
const strength = String.raw`\d[\d./]*(?:kg|mg|mcg|[µμ]?g|ml|ui|u|unità)(?:\/(?!die|d[iì]|giorno|sett|mese)[^\s,;()]+)?`;
const onlyStrength = new RegExp(`^${strength}$`, 'u'), twoUnits = new RegExp(`^(?!${strength} )(?=.*${strength}).*${oneUnit.source}.*${oneUnit.source}`, 'u');
const strengths = (dosage: string) => [...dosage.matchAll(new RegExp(String.raw`(?:\d[\d./]* ?(?:[-+–x×*eoa]|oppure|poi|fino a) ?)*${strength}(?: ?[-+–x×*] ?\d[^\s,;()]*)*(?!\p{L})`, 'gu'))];
const bareName = (name?: string | null) => name?.replace(/\s+\d[\d.,/+\s]*(?:(?:mg|mcg|g|ml|ui|u|[µμ]g)\b.*|%.*)?$/iu, '');
const nameDose = (name?: string | null) => [...normalizeDosage(name).matchAll(/\b\d[\d.]*(?![\d.]|c[aeop]|bust|fial|flac)[^\s,;()/+]*/gu)].join(' ');

export function doseIncluded(stored: Medicine, dosage?: string | null) {
    const part = writtenDosage(dosage), full = writtenDosage(stored.dosage), dose = without(full, frequency);
    return ['', full, dose].includes(part) || onlyStrength.test(part) && part === (without(dose, oneUnit) || packStrength(stored.drugName)) && !twoUnits.test(dose);
}
export function doseRecorded(stored: Medicine, dosage?: string | null) {
    const part = writtenDosage(dosage), full = writtenDosage(stored.dosage), named = part === packStrength(stored.drugName) || full.startsWith(part + ' ');
    return doseIncluded(stored, dosage) || onlyStrength.test(part) && named && strengths(full).every(([written]) => written === part);
}

const sameMedicine = (first: Medicine, second: Medicine) => sameDrug(first, second)
    || sameDrug({ ...first, drugName: bareName(first.drugName) }, { ...second, drugName: bareName(second.drugName) });
const plainName = (name?: string | null) => bareName(name)?.replace(/\s+(?:da|cpr?|cps|compress[ea]|capsul[ea]|fial[ae]|bustin[ae]|gocce|cerott[oi]|\d+(?:[.,]\d+)?\s*(?:(?:micro|milli)?gramm[oi]|millilitr[oi]))\b.*/iu, '');
const presentation = (drug: Medicine) => ({ drugName: plainName(drug.drugName), activePrinciple: plainName(drug.activePrinciple) });
export const relatedMedicine = (a: Medicine, b: Medicine) => sameMedicine(a, b) || sameDrug(presentation(a), presentation(b));
function samePack(stored: Medicine, proposed: Medicine, included = doseIncluded) {
    const pack = nameDose(proposed.drugName), own = nameDose(stored.drugName);
    return !pack || (own ? (own + ' ').startsWith(pack + ' ') : included(stored, pack));
}
const covers = (stored: Medicine, proposed: Medicine, included = doseIncluded) => samePack(stored, proposed, included) && included(stored, proposed.dosage);
export const completeness = (drug: Medicine, visit: Medicine[]) => visit.filter(other => sameMedicine(other, drug) && covers(drug, other)).length + Number(Boolean(writtenDosage(drug.dosage)));

export function compareTherapies<T extends TherapyRow>(rows: T[], drug: Record<string, string | null | undefined>, sameVisit: Medicine[] = []) {
    const same = rows.filter(row => sameMedicine(row, drug)), others = sameVisit.filter(other => sameMedicine(other, drug));
    const status = parseTherapyStatus(drug.status) ?? '', dosage = drug.dosage;
    const having = (wanted: string) => same.filter(row => parseTherapyStatus(row.status) === wanted);
    const sameCourse = having(status).filter(row => status !== 'completed' || sameDay(row.startDate, drug.startDate));
    const current = ['active', 'suspended'].map(having).find(found => found.length), matches = current ?? having('unverified');
    const candidates = status === 'active' ? matches : sameCourse;
    const targets = current ?? candidates.filter(row => covers(row, drug, doseRecorded)), [row] = targets;
    const equivalent = (status === 'unverified' || parseTherapyStatus(row?.status) === status) && sameCourse.some(found => covers(found, drug, doseRecorded));
    const ambiguous = [...rows, ...sameVisit].some(other => parseTherapyStatus(other.status) !== 'completed' && !sameMedicine(other, drug) && sameDrug(presentation(other), presentation(drug)));
    const conflict = ambiguous ? 'Il nome o la confezione sono simili a una terapia in scheda. Controlla i due medicinali nella scheda.'
        : others.some(other => !covers(other, drug) && !covers(drug, other)) ? 'Due dosi diverse per lo stesso farmaco.'
        : status === 'unverified' && !equivalent && [...same, ...others].some(other => parseTherapyStatus(other.status) === 'active')
            ? 'Questa terapia è già in corso. Scegli «In corso» o scarta la proposta.' : undefined;
    if (conflict || equivalent) return { matches, equivalent: !conflict, changes: {}, reason: conflict };
    if (status === 'completed' && clinicalDay(row?.startDate) && clinicalDay(drug.startDate) && !sameDay(row?.startDate, drug.startDate))
        return { matches, equivalent, changes: {}, reason: 'Le date di inizio sono diverse. Controlla il periodo della terapia nella scheda.' };
    if (row ? (status !== 'suspended' || sameCourse.includes(row)) && !doseRecorded(row, dosage) : candidates.length)
        return { matches, equivalent, changes: {}, reason: 'La dose è diversa. Controlla la fonte e modifica la terapia nella scheda.' };
    const wrongPack = row && !samePack(row, drug, doseRecorded);
    const target = targets.length === 1 && row?.version && !wrongPack && isTherapyTransitionAllowed(row.status ?? '', status)
        ? { therapyId: row.id, expectedVersion: row.version } : undefined;
    const reason = status && !target && (row || drug.documentedSuspension)
        ? targets.length > 1 ? 'Ci sono più terapie compatibili. Verifica quale modificare nella scheda.'
        : wrongPack ? 'La dose riferita non corrisponde al nome del farmaco in scheda. Modifica la terapia nella scheda.'
        : 'Non trovo una sola terapia in corso da modificare.'
        : !row && ['suspended', 'completed'].includes(status) && !drug.startDate
            ? 'Per una terapia sospesa o conclusa serve la data di inizio. Premi Correggi e compila «Dal», oppure scegli «Da verificare».' : undefined;
    return { matches, equivalent, target, changes: target ? { status } : {}, reason };
}
