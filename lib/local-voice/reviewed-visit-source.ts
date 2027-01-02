import { admitsFact, fact, type CatalogContains, type VisitSegment } from '../desktop-chat/release-contract';
import { ANY_RELATIVE, hasNegation, labelSource, therapyInformant } from '../domain/documents/clinical-context-lexicon';
import lexicon from './spoken-visit-lexicon.json' with { type: 'json' };

export type KnownDrug = Readonly<{ atc: string; names: readonly string[] }>;
export type ReviewedVisitSource = Readonly<{ candidates: VisitSegment[]; unrepresented: boolean }>;
export type SpeakerRole = 'clinician' | 'patient' | 'caregiver' | 'third_party' | 'unknown';
export type SpeakerProvenance = 'clinician_declared' | 'diarized_estimated' | 'transcript_label' | 'unknown';
export type ReporterRole = SpeakerRole;
export type ClinicalSubject = 'patient' | 'family_member' | 'third_party' | 'unknown';
export type PatientIdentityStatus = 'established' | 'unestablished' | 'discordant';
export type SpokenTherapyStatus = 'active' | 'stopped' | 'refused' | 'never_taken' | 'uncertain';
export type DoseStatus = 'absent' | 'single' | 'corrected' | 'conflict';
export type AbstentionReason = 'negation_or_refusal' | 'third_party' | 'ambiguous_subject' | 'speaker_role_conflict'
    | 'unresolved_dose_conflict' | 'phone_call' | 'interruption' | 'reaction_or_intolerance' | 'unrepresented';
export type SpokenTurn = Readonly<{ turnIndex: number; speakerRole: SpeakerRole; speakerProvenance: SpeakerProvenance; text: string }>;
export type SpokenAbstention = Readonly<{ turnIndex: number; speakerRole: SpeakerRole; reporterRole: ReporterRole }>
    & Readonly<{ clinicalSubject: ClinicalSubject; reason: AbstentionReason; quote: string }>;
export type ReviewedVisitAnalysis = ReviewedVisitSource
    & Readonly<{ turns: readonly SpokenTurn[]; abstentions: readonly SpokenAbstention[] }>;
type Doubt = AbstentionReason | 'relative';
type Cue = keyof typeof lexicon.cues;
type DrugPattern = Readonly<{ atc: string; pattern: RegExp }>;
type Fact = ReturnType<typeof fact.parse>;
type Recall = 'therapies' | 'recentTherapies' | 'recentFacts';

export const MAX_VOICE_CANDIDATES = 32;
const MAX_TEXT = 64_000;
const GROUP_START = /(?=[,:]|\s(?:ma|mentre|pero|invece|poi)\s)/u;
const CLAUSE_START = /(?=[,:]|\s(?:e|ed|ma|mentre|pero|invece|poi)\s)/u;
const SENTENCE_BREAK = /(?<=\?)|(?<!\d)[.!;]+|[.!;]+(?!\d)/u;
const GROUPED_DIGITS = /^[1-9]\d{0,2}(?:[., ]\d{3})+(?:[.,]\d+)?$/u;
const DOUBTED_SUBJECTS: Partial<Record<Doubt, ClinicalSubject>> = {
    negation_or_refusal: 'patient',
    unresolved_dose_conflict: 'patient',
    reaction_or_intolerance: 'patient',
    third_party: 'third_party',
    relative: 'family_member',
};
const SPEAKERS: readonly (readonly [Cue, SpeakerRole, SpeakerProvenance, Doubt?])[] = [
    ['clinicianLabel', 'clinician', 'transcript_label'],
    ['patientLabel', 'patient', 'transcript_label'],
    ['caregiverLabel', 'caregiver', 'transcript_label', 'ambiguous_subject'],
    ['thirdPartyLabel', 'third_party', 'transcript_label', 'third_party'],
    ['diarizedLabel', 'unknown', 'diarized_estimated', 'speaker_role_conflict'],
    ['undeclaredLabel', 'unknown', 'unknown', 'speaker_role_conflict'],
];
const SENTENCE_DOUBTS: readonly (readonly [Cue, Doubt])[] = [
    ['stranger', 'third_party'],
    ['relative', 'relative'],
    ['uncertain', 'unresolved_dose_conflict'],
    ['avoided', 'negation_or_refusal'],
    ['question', 'ambiguous_subject'],
];
const RETRACTIONS: readonly (readonly [Cue, Doubt, Recall])[] = [
    ['restatedDose', 'unresolved_dose_conflict', 'therapies'],
    ['bareRefusal', 'negation_or_refusal', 'recentFacts'],
    ['restatedValue', 'unresolved_dose_conflict', 'recentFacts'],
    ['takenByRelative', 'relative', 'therapies'],
    ['takenByStranger', 'third_party', 'therapies'],
    ['neverOrNoMore', 'negation_or_refusal', 'recentTherapies'],
    ['noLongerTaken', 'negation_or_refusal', 'therapies'],
];
const VISIT_DOUBTS: readonly (readonly [Cue, Doubt])[] = [['wrongPatient', 'ambiguous_subject']];
const TURN_DOUBTS: readonly (readonly [Cue, Doubt])[] = [['phoneCall', 'phone_call']];
const REPORTERS: readonly (readonly [Cue, ReporterRole])[] = [['caregiverReport', 'caregiver'], ['patientReport', 'patient']];

const fold = (value: string) => value.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase();
const NUMBERS = new Map(Object.entries(lexicon.numbers));
const UNITS = new Map(Object.entries(lexicon.units).flatMap(([unit, names]) => names.map(name => [fold(name), unit] as const)));
const VOCABULARY: Readonly<Record<string, readonly string[]>> = { ...lexicon.vocabulary,
    number: [...NUMBERS.keys()], unit: [...UNITS.keys()], italianRelative: [ANY_RELATIVE.source] };
const alternatives = (sources: readonly string[]) => `(?:${sources.join('|')})`;
const anyOf = (entries: readonly string[]): string =>
    alternatives(entries.map(entry => entry.replace(/<(\w+)>/gu, (_, name: string) => {
        if (!Object.hasOwn(VOCABULARY, name)) throw new Error(`Unknown vocabulary entry: ${name}`);
        return anyOf(VOCABULARY[name]);
    })));
const CUES = new Map(Object.entries(lexicon.cues).map(([name, entries]) => [name, new RegExp(anyOf(entries), 'u')]));
const NOT_A_DENIAL = new RegExp(anyOf(lexicon.notADenial), 'gu');
const CLOSING = new RegExp(anyOf(lexicon.closing), 'u');
const DOSE = new RegExp(anyOf([String.raw`(?<![\p{L}\d])(<amount>)\s*(<unit>)(?![\p{L}\d])`]), 'gu');
const MEASURES = lexicon.measures.map(({ names, value, codes }) =>
    ({ codes, pattern: new RegExp(String.raw`(?<![\p{L}])${anyOf(names)}(?![\p{L}])[^\d]{0,24}?${value}`, 'giu') }));

const says = (cue: Cue, ...texts: readonly string[]) => texts.some(text => CUES.get(cue)?.test(text) === true);
const amount = (value: string) => NUMBERS.get(value) ?? Number(value.replace(GROUPED_DIGITS, 'NaN').replace(',', '.'));
const denies = (sentence: string) => hasNegation(sentence.trim().replace(NOT_A_DENIAL, '')) || says('denial', sentence);
const matching = <Row extends readonly [Cue, ...unknown[]]>(rows: readonly Row[], ...texts: readonly string[]) =>
    rows.filter(([cue]) => says(cue, ...texts));
const referenceOf = (value: Fact) => value.kind === 'therapy' ? value.atc : value;

function drugPattern(atc: string, names: readonly string[]): DrugPattern {
    const spoken = names.map(name => fold(name.trim())).filter(name => name.length >= 3).map(name => labelSource(name));
    const name = String.raw`(?<![\p{L}\d])${alternatives([...spoken, '(?!)'])}(?![\p{L}\d])`;
    return { atc, pattern: new RegExp(`${name}${anyOf(['<doseLead><dose>(?:<doseCorrection><dose>)*'])}?`, 'gu') };
}

function turnsOf(text: string, drugs: readonly DrugPattern[]) {
    const label = anyOf(['<turnLabel>']).replace('DRUG', () => alternatives(['(?!)', ...drugs.map(({ pattern }) => pattern.source)]));
    const turnStart = new RegExp(String.raw`\n|(?<=[.!?;])(?!(?<=\b\p{L}\.)\p{L}\.)(?=${label})`, 'iu');
    const opening = new RegExp(`^${label}`, 'iu');
    const turns: Readonly<{ turn: SpokenTurn; labelDoubt: Doubt | undefined }>[] = [];
    for (const line of text.trim().normalize('NFC').split(turnStart).filter(part => part.trim())) {
        const said = line.replace(opening, '');
        const unlabelled = [null, 'unknown', 'unknown', turns.at(-1)?.labelDoubt] as const;
        const [, speakerRole, speakerProvenance, labelDoubt] =
            matching(SPEAKERS, fold(line.slice(0, line.length - said.length)))[0] ?? unlabelled;
        turns.push({ labelDoubt, turn: { turnIndex: turns.length, speakerRole, speakerProvenance, text: said.trim() } });
    }
    return turns;
}

function withoutReactionDrugs(sentence: string, mentionsDrug: (clause: string) => boolean) {
    const groups = sentence.split(GROUP_START);
    const firstReaction = groups.findIndex(group => says('reaction', group));
    if (firstReaction < 0) return sentence;
    const isTaken = (clause: string, index: number) => !says('reaction', groups[index])
        && (says('continued', clause) || (index < firstReaction && says('dosed', clause)));
    return groups.flatMap((group, index) => group.split(CLAUSE_START)
        .map(clause => mentionsDrug(clause) && !isTaken(clause, index) ? ' altro' : clause)).join('');
}

function therapyIn(spoken: string, drugs: readonly DrugPattern[]) {
    const mentionsDrug = (clause: string) => drugs.some(({ pattern }) => clause.search(pattern) >= 0);
    const sentence = withoutReactionDrugs(spoken, mentionsDrug);
    const mentions = drugs.flatMap(({ atc, pattern }) =>
        Array.from(sentence.matchAll(pattern), ([mention]) => ({ atc, doses: [...mention.matchAll(DOSE)] })));
    const atcs = new Set(mentions.map(({ atc }) => atc));
    const finalDoses = mentions.flatMap(({ doses }) => doses.slice(-1));
    if (atcs.size > 1 || finalDoses.length > 1) return { therapies: [], partial: true };
    const clauses = sentence.split(CLAUSE_START);
    const own = clauses.filter(mentionsDrug);
    const stops = clauses.filter(clause => says('stopped', clause));
    const continued = own.some(clause => says('continued', clause));
    const precedesDrug = (clause: string) => clauses.indexOf(clause) < clauses.indexOf(own[0]);
    const sharesStop = stops.some(stop => precedesDrug(stop) ? !continued
        : !(continued || finalDoses.length) || says('collective', stop));
    const status = own.some(clause => stops.includes(clause)) ? 'stopped' : 'active';
    const dosed = finalDoses.map(([, value, unit]) => ({ dose: amount(value), unit: UNITS.get(unit) })).find(({ dose }) => dose > 0);
    const therapies = [...atcs].filter(() => status === 'stopped' || !sharesStop)
        .map(atc => ({ kind: 'therapy', atc, status, dose: null, unit: null, ...dosed }));
    const attachedDoses = mentions.flatMap(({ doses }) => doses).length;
    const partial = says('reaction', spoken) || stops.some(stop => !own.includes(stop))
        || [...sentence.matchAll(DOSE)].length > attachedDoses;
    return { therapies, partial };
}

const measuresIn = (quote: string, denied: boolean) => MEASURES.flatMap(({ pattern, codes }) =>
    [...quote.split(',').filter(part => !denied || !denies(fold(part))).join(',').matchAll(pattern)].flatMap(([, ...values]) =>
        codes.map(({ loinc, unit }, index) => ({ kind: 'measurement', loinc, value: amount(values[index]), unit }))));

export function analyzeReviewedVisitSource(
    text: string, drugs: readonly KnownDrug[], contains: CatalogContains, dayOffset = 0): ReviewedVisitAnalysis {
    if (!text?.trim() || text.length > MAX_TEXT) return { candidates: [], unrepresented: true, turns: [], abstentions: [] };
    const known = [...new Set(drugs.map(({ atc }) => atc))]
        .map(atc => drugPattern(atc, drugs.filter(drug => drug.atc === atc).flatMap(({ names }) => names)));
    const turns = turnsOf(text, known);
    const withdrawn = new Map<string | Fact, Doubt>();
    const withdraw = (references: readonly (string | Fact)[], doubt: Doubt) =>
        references.forEach(reference => withdrawn.set(reference, withdrawn.get(reference) ?? doubt));
    let heard: Record<Recall, (string | Fact)[][]> = { therapies: [], recentTherapies: [], recentFacts: [] };
    let otherPerson = false;
    let otherNamed = false;
    let asked = false;
    let acknowledged = false;
    const visitDoubts = turns.filter(({ turn }) => turn.speakerRole !== 'patient').flatMap(({ turn }) => matching(VISIT_DOUBTS, fold(turn.text)));
    const readings = turns.flatMap(({ labelDoubt, turn: { text: said, turnIndex, speakerRole } }) => {
        const turnDoubt = labelDoubt ?? [...visitDoubts, ...matching(TURN_DOUBTS, fold(said))][0]?.[1];
        const asks = said.endsWith('?');
        acknowledged = says('acknowledgement', fold(said)) || (acknowledged && speakerRole === 'patient');
        const keepsSubject = speakerRole === 'unknown' || asked || asks || acknowledged;
        otherPerson &&= keepsSubject;
        otherNamed &&= keepsSubject;
        asked = asks;
        return said.split(SENTENCE_BREAK).map(part => part.trim()).filter(Boolean).map((quote) => {
            const sentence = fold(quote).replace(/\s+/gu, ' ');
            const returns = otherNamed && says('returnsToOtherPerson', sentence);
            const theirs = (otherPerson || returns) && !says('patientSubject', sentence);
            otherPerson = theirs || says('turnsToOtherPerson', sentence);
            otherNamed ||= otherPerson;
            const named = known.filter(({ pattern }) => sentence.search(pattern) >= 0);
            const withoutNames = named.reduce((rest, { pattern }) => rest.replace(pattern, 'farmaco'), sentence);
            const [, sentenceDoubt] = matching(SENTENCE_DOUBTS, sentence, withoutNames)[0] ?? [];
            const blocked = turnDoubt ?? sentenceDoubt ?? (theirs ? 'ambiguous_subject' : undefined);
            const denied = denies(sentence);
            const refused = denied || says('finishedIt', withoutNames) || says('takenInThePast', withoutNames);
            const { therapies, partial } = blocked || refused ? { therapies: [], partial: true } : therapyIn(sentence, named);
            const facts = [...therapies, ...(blocked ? [] : measuresIn(quote, denied))]
                .flatMap(value => fact.safeParse(value).data ?? [])
                .filter(value => admitsFact(value, 'recorded_visit', contains));
            for (const [, doubt, recall] of matching(RETRACTIONS, sentence.replace(CLOSING, ''))) {
                heard[recall].slice(says('plural', sentence) ? 0 : -1).forEach(references => withdraw(references, doubt));
            }
            const atcs = named.map(({ atc }) => atc);
            const disowned = refused || says('unsettled', sentence, withoutNames) || (!blocked && says('dosed', sentence));
            if (disowned && !therapies.length && !says('otherPerson', sentence.replace(therapyInformant, ''))) {
                withdraw(atcs, says('uncertain', sentence, withoutNames) ? 'unresolved_dose_conflict' : 'negation_or_refusal');
            }
            if (says('openQuestion', sentence)) heard = { ...heard, recentTherapies: [], recentFacts: [] };
            if (atcs.length) [heard.therapies, heard.recentTherapies].forEach(list => list.push(atcs));
            if (atcs.length || facts.length) heard.recentFacts.push([...atcs, ...facts.map(referenceOf)]);
            const unread = says('reaction', sentence) ? 'reaction_or_intolerance' : 'unrepresented';
            const reporterRole = matching(REPORTERS, sentence)[0]?.[1] ?? speakerRole;
            const incomplete = refused ? 'negation_or_refusal' : unread;
            const doubt = blocked ?? (partial || !facts.length ? incomplete : undefined);
            return { facts, doubt, spoken: { turnIndex, speakerRole, reporterRole, quote } };
        });
    });
    const superseded = new Set<Fact>();
    const therapies = readings.flatMap(({ facts }) => facts).filter(value => value.kind === 'therapy');
    for (const { atc } of known) {
        const stated = therapies.filter(therapy => therapy.atc === atc);
        const dosed = stated.filter(({ dose }) => dose);
        if (new Set(stated.map(({ status }) => status)).size > 1) withdraw([atc], 'negation_or_refusal');
        if (new Set(dosed.map(({ dose, unit }) => `${dose} ${unit}`)).size > 1) withdraw([atc], 'unresolved_dose_conflict');
        const kept = dosed[0] ?? stated.at(-1);
        stated.filter(therapy => therapy !== kept).forEach(therapy => superseded.add(therapy));
    }
    const candidates: VisitSegment[] = [];
    const abstentions = readings.flatMap(({ facts, doubt, spoken }): SpokenAbstention[] => {
        const kept = facts.filter(value => !superseded.has(value) && !withdrawn.has(referenceOf(value)));
        const room = MAX_VOICE_CANDIDATES - candidates.length;
        candidates.push(...kept.slice(0, room).map(value => ({ kind: 'candidate' as const, dayOffset, value })));
        const withdrawal = facts.map(value => withdrawn.get(referenceOf(value))).find(Boolean);
        const reason = withdrawal ?? doubt ?? (kept.length > room ? 'unrepresented' : undefined);
        if (!reason) return [];
        const clinicalSubject = DOUBTED_SUBJECTS[reason] ?? 'unknown';
        return [{ ...spoken, reason: reason === 'relative' ? 'third_party' : reason, clinicalSubject }];
    });
    return { candidates, unrepresented: abstentions.length > 0, abstentions, turns: turns.map(({ turn }) => turn) };
}

export function reviewedVisitSource(...visit: Parameters<typeof analyzeReviewedVisitSource>): ReviewedVisitSource {
    const { candidates, unrepresented } = analyzeReviewedVisitSource(...visit);
    return { candidates, unrepresented };
}
