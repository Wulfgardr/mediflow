import { z } from 'zod';
import { admitsFact, fact, relativeDay, type CatalogContains } from '../../desktop-chat/release-contract';
import { analyzeReviewedVisitSource, MAX_VOICE_CANDIDATES, type AbstentionReason, type ClinicalSubject, type DoseStatus, type KnownDrug,
    type PatientIdentityStatus, type SpeakerProvenance, type SpeakerRole, type SpokenAbstention, type SpokenTherapyStatus } from '../../local-voice/reviewed-visit-source';
export type * from '../../local-voice/reviewed-visit-source';

export const SCRIBE_PIPELINE_SCHEMA_VERSION = 'mediflow.scribe.pipeline.v1';
const speakerRole = z.enum(['clinician', 'patient', 'caregiver', 'third_party', 'unknown'] satisfies readonly SpeakerRole[]);
const speakerProvenance = z.enum(['clinician_declared', 'diarized_estimated', 'transcript_label', 'unknown'] satisfies readonly SpeakerProvenance[]);
const clinicalSubject = z.enum(['patient', 'family_member', 'third_party', 'unknown'] satisfies readonly ClinicalSubject[]);
const patientIdentityStatus = z.enum(['established', 'unestablished', 'discordant'] satisfies readonly PatientIdentityStatus[]);
const therapyStatus = z.enum(['active', 'stopped', 'refused', 'never_taken', 'uncertain'] satisfies readonly SpokenTherapyStatus[]).nullable();
const doseStatus = z.enum(['absent', 'single', 'corrected', 'conflict'] satisfies readonly DoseStatus[]);
const reason = z.enum(['negation_or_refusal', 'third_party', 'ambiguous_subject', 'speaker_role_conflict', 'unresolved_dose_conflict',
    'phone_call', 'interruption', 'reaction_or_intolerance', 'unrepresented'] satisfies readonly AbstentionReason[]);
const analyzerStatus = z.enum(['not_provided', 'accepted', 'rejected_output', 'rejected_subject', 'rejected_evidence', 'failed']);
const milliseconds = z.number().nonnegative();
const identifier = z.string().min(1).max(256);
const spokenText = z.string().normalize('NFC').overwrite(text => text.replace(/\s+/gu, ' ')).trim().min(1);
const language = z.string().regex(/^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8})*$/u).default('und');
const speakerSlot = { speakerSlotId: identifier.nullable().default(null), confidence: z.number().min(0).max(1).nullable().default(null) };
export const scribeTurn = z.strictObject({ turnId: identifier, startMs: milliseconds, endMs: milliseconds, text: spokenText, language,
    speakerRole: speakerRole.default('unknown'), speakerProvenance: speakerProvenance.default('unknown'), ...speakerSlot }).refine(({ startMs, endMs }) => startMs <= endMs);
const scribeTurns = z.array(scribeTurn).refine(turns => new Set(turns.map(({ turnId }) => turnId)).size === turns.length);
const scribeDiarization = z.array(z.strictObject({ turnId: identifier, speakerRole,
    speakerProvenance: speakerProvenance.exclude(['clinician_declared']), ...speakerSlot }));
const evidence = z.strictObject({ turnId: identifier, startMs: milliseconds, endMs: milliseconds, quote: spokenText });
export const scribeFactCandidate = z.strictObject({ value: fact, evidence, speakerRole, speakerProvenance, reporterRole: speakerRole,
    clinicalSubject, therapyStatus, doseStatus });
const scribeProposal = scribeFactCandidate.extend({ origin: z.enum(['deterministic', 'analyzer']) });
const scribeExclusion = scribeFactCandidate.extend({ value: fact.nullable(), doseStatus: doseStatus.nullable(), reason });
type Candidate = z.infer<typeof scribeFactCandidate>;
type Proposal = z.infer<typeof scribeProposal>;
type Exclusion = z.infer<typeof scribeExclusion>;
type Valued = Pick<Candidate, 'value'>;
type Awaitable<T> = T | Promise<T>;
type TurnStage = (turns: readonly ScribeTurn[]) => Awaitable<unknown>;
export type ScribeTurn = z.infer<typeof scribeTurn>;
export type ScribeProposalBatch = z.infer<typeof scribeProposalBatch>;
export type ScribeContext = Readonly<{ drugs: readonly KnownDrug[]; contains: CatalogContains; patientIdentityStatus: PatientIdentityStatus; dayOffset?: number }>;
type JudgedVisit = Pick<ScribeContext, 'drugs' | 'patientIdentityStatus'>
    & Readonly<{ turns: readonly ScribeTurn[]; proposals: readonly Proposal[]; excluded: readonly Exclusion[] }>;
export type ScribeStages<Captured> = Readonly<{
    capture: () => Awaitable<Captured>; transcribe: (captured: Captured) => Awaitable<unknown>; diarize?: TurnStage; analyze?: TurnStage }>;

const LABELS: Readonly<Record<SpeakerRole, string>> = { clinician: 'Medico', patient: 'Paziente', caregiver: 'Caregiver', third_party: 'Terzo', unknown: 'Ignoto' };
const keyOf = ({ value }: Valued) => JSON.stringify(value);
const atcOf = ({ value }: Valued) => value.kind === 'therapy' ? value.atc : undefined;
const codeOf = (item: Valued) => item.value.kind === 'measurement' ? item.value.loinc : atcOf(item);
const dosing = ({ value }: Valued): Pick<Candidate, 'therapyStatus' | 'doseStatus'> => value.kind === 'therapy'
    ? { therapyStatus: value.status, doseStatus: value.dose === null ? 'absent' : 'single' } : { therapyStatus: null, doseStatus: 'absent' };
const speakerIsUnknown = (turn: Pick<ScribeTurn, 'speakerRole' | 'speakerProvenance'>) => [turn.speakerRole, turn.speakerProvenance].includes('unknown');
const isItalian = (turn: ScribeTurn) => turn.language.split('-')[0] === 'it';
const lineOf = (turn: ScribeTurn) => `${LABELS[speakerIsUnknown(turn) ? 'unknown' : turn.speakerRole]}: ${turn.text}`;
const visitText = (turns: readonly ScribeTurn[]) => turns.map(lineOf).join('\n');
const factsIn = (text: string, drugs: readonly KnownDrug[], contains: CatalogContains = () => true) =>
    analyzeReviewedVisitSource(text, drugs, contains).candidates.flatMap(item => item.kind === 'candidate' ? [{ value: item.value }] : []);
const anchored = ({ startMs, endMs, quote }: Candidate['evidence'], turn: ScribeTurn | undefined) =>
    [turn?.text.includes(quote), Number(turn?.startMs) <= startMs, startMs <= endMs, endMs <= Number(turn?.endMs)].every(Boolean);
const distinct = <Item extends Valued>(items: readonly Item[]) =>
    items.filter((item, index) => items.findIndex(other => keyOf(other) === keyOf(item)) === index);
const differs = (a: Valued, b: Valued) => [codeOf(a) !== undefined, codeOf(a) === codeOf(b), keyOf(a) !== keyOf(b)].every(Boolean);

function isStated(item: Valued, text: string, drugs: readonly KnownDrug[]) {
    const ownNames = drugs.filter(({ atc }) => atc === atcOf(item));
    return [ownNames, drugs].some(known => factsIn(text, known).some(stated => keyOf(stated) === keyOf(item)));
}

function isContradicted(proposal: Proposal, exclusion: Exclusion, { turns, drugs }: JudgedVisit) {
    const positionOf = ({ turnId }: Candidate['evidence']) => turns.findIndex(turn => turn.turnId === turnId);
    const distance = positionOf(exclusion.evidence) - positionOf(proposal.evidence);
    const quote = exclusion.evidence.quote.toLocaleLowerCase('it');
    const names = drugs.filter(({ atc }) => atc === atcOf(proposal)).flatMap(drug => drug.names);
    if (exclusion.reason === 'unrepresented') return false;
    if (proposal.origin === 'analyzer') return [distance === 0, distance > 0 && exclusion.reason === 'negation_or_refusal',
        names.some(name => quote.includes(name.trim().toLocaleLowerCase('it')))].some(Boolean);
    return [distance === 0, names.length, exclusion.reason !== 'reaction_or_intolerance',
        exclusion.evidence.quote.includes(proposal.evidence.quote)].every(Boolean);
}

function rejectionOf(proposal: Proposal, visit: JudgedVisit) {
    const position = visit.turns.findIndex(({ turnId }) => turnId === proposal.evidence.turnId);
    const turn = visit.turns[position];
    const expected = dosing(proposal);
    const rivals = [...visit.proposals, ...visit.excluded.flatMap(({ value }) => value ? [{ value }] : [])];
    const subject = [visit.patientIdentityStatus === 'established', proposal.clinicalSubject === 'patient', !speakerIsUnknown(proposal),
        [undefined, proposal.speakerRole].includes(turn?.speakerRole), [undefined, proposal.speakerProvenance].includes(turn?.speakerProvenance)];
    const support = [
        anchored(proposal.evidence, turn), proposal.therapyStatus === expected.therapyStatus,
        proposal.doseStatus !== 'conflict', (proposal.doseStatus === 'absent') === (expected.doseStatus === 'absent'),
        visit.turns.slice(position).every(isItalian),
        isStated(proposal, `${LABELS.clinician}: ${proposal.evidence.quote}`, visit.drugs),
        isStated(proposal, visitText(visit.turns), visit.drugs),
        !rivals.some(rival => differs(proposal, rival)),
        !visit.excluded.some(exclusion => isContradicted(proposal, exclusion, visit)),
    ];
    return ([['rejected_subject', subject], ['rejected_evidence', support]] as const).find(([, checks]) => !checks.every(Boolean))?.[0];
}

export const scribeProposalBatch = z.strictObject({
    schemaVersion: z.literal(SCRIBE_PIPELINE_SCHEMA_VERSION), patientIdentityStatus, dayOffset: relativeDay.default(0),
    capture: z.strictObject({ venue: z.literal('local_process'), egress: z.literal('none'), audioRetainedOnCloud: z.literal(false) }),
    drugs: z.array(z.object({ atc: z.string(), names: z.array(z.string()) })),
    turns: scribeTurns, proposals: z.array(scribeProposal), excluded: z.array(scribeExclusion), unrepresented: z.boolean(), analyzerStatus,
    reviewRequired: z.literal(true), apply: z.literal('none'), clinicalWrites: z.literal(0),
    stageLatenciesMs: z.record(z.enum(['capture', 'transcription', 'diarization', 'analysis', 'proposals']), milliseconds),
}).superRefine((batch, context) => Object.entries({
    proposals: batch.proposals.map(proposal => !rejectionOf(proposal, batch)),
    analyzerStatus: batch.proposals.map(({ origin }) => [origin === 'deterministic', batch.analyzerStatus === 'accepted'].some(Boolean)),
    excluded: batch.excluded.map(item => anchored(item.evidence, batch.turns.find(({ turnId }) => turnId === item.evidence.turnId))),
    unrepresented: [batch.unrepresented || !batch.excluded.length],
}).filter(([, checks]) => !checks.every(Boolean)).forEach(([path]) => context.addIssue({ code: 'custom', path: [path], message: `${path}_invariant` })));

function diarized(turns: readonly ScribeTurn[], output: unknown) {
    const speakers = scribeDiarization.parse(output);
    if (turns.filter(({ turnId }) => speakers.some(speaker => speaker.turnId === turnId)).length !== speakers.length) throw new Error('SCRIBE_DIARIZATION_MISMATCH');
    return turns.map(turn => turn.speakerProvenance === 'clinician_declared' ? turn
        : { ...turn, ...speakers.find(({ turnId }) => turnId === turn.turnId) });
}

function readVisit(spoken: readonly ScribeTurn[], { drugs, contains, patientIdentityStatus: identity }: ScribeContext) {
    const read = (text: string, catalogue = contains) => analyzeReviewedVisitSource(text, drugs, catalogue);
    const hasOneVoice = ({ text }: ScribeTurn) => read(text).turns.map(turn => turn.text).join('\n') === text;
    const turns = spoken.map((turn): ScribeTurn => ({ ...turn, speakerRole: hasOneVoice(turn) ? turn.speakerRole : 'unknown' }));
    const owners = turns.flatMap(turn => read(lineOf(turn)).turns.map(() => turn));
    const { abstentions, turns: heard, unrepresented } = read(visitText(turns));
    if (heard.length !== owners.length) throw new Error('SCRIBE_VISIT_UNREADABLE');
    const sourceOf = ({ turnId, startMs, endMs, ...turn }: ScribeTurn, quote: string, reporterRole: SpeakerRole) => ({ reporterRole,
        speakerRole: turn.speakerRole, speakerProvenance: turn.speakerProvenance, evidence: { turnId, startMs, endMs, quote } });
    const located = (said: readonly SpokenAbstention[]) => said.flatMap(item => owners.slice(item.turnIndex, item.turnIndex + 1)
        .map(turn => ({ item, turn, text: item.quote, source: sourceOf(turn, item.quote, item.reporterRole) })));
    const withheld = located(abstentions);
    const sentences = located(read(visitText(turns), () => false).abstentions
        .filter(a => !abstentions.some(b => a.turnIndex === b.turnIndex && a.quote === b.quote)));
    const remainders = turns.map(turn => ({ turn, source: sourceOf(turn, turn.text, 'unknown'),
        text: withheld.filter(place => place.turn === turn).reduce((rest, { text }) => rest.replace(text, ''), turn.text) }));
    const places = [...sentences, ...remainders, ...withheld]
        .map(place => ({ ...place, keys: factsIn(`${LABELS.clinician}: ${place.text}`, drugs, contains).map(keyOf) }));
    const found = distinct(factsIn(visitText(turns), drugs, contains)).flatMap(item => places.filter(({ keys }) => keys.includes(keyOf(item))).slice(0, 1)
        .map(({ source }): Candidate => ({ ...item, ...source, ...dosing(item), clinicalSubject: 'patient' })))
        .map(candidate => ({ candidate, proposal: { ...candidate, origin: 'deterministic' as const } }));
    const abstained = withheld.map(({ item, source }): Exclusion => ({ ...source, value: null, clinicalSubject: item.clinicalSubject,
        reason: item.reason, therapyStatus: null, doseStatus: item.reason === 'unresolved_dose_conflict' ? 'conflict' : null }));
    const judged = found.map(({ candidate, proposal }) => ({ candidate, proposal,
        barrier: ([
            ['ambiguous_subject', identity !== 'established'],
            ['speaker_role_conflict', speakerIsUnknown(proposal)],
            ['unrepresented', rejectionOf(proposal, { turns, drugs, patientIdentityStatus: identity, proposals: found.map(item => item.proposal), excluded: abstained })],
        ] as const).find(([, applies]) => applies)?.[0],
    }));
    const proposals = judged.filter(({ barrier }) => !barrier).map(({ proposal }) => proposal);
    const excluded = [...abstained, ...judged.flatMap(({ candidate, barrier }): Exclusion[] =>
        barrier ? [{ ...candidate, clinicalSubject: 'unknown', reason: barrier }] : [])];
    return { turns, drugs, patientIdentityStatus: identity, proposals, excluded,
        unrepresented: [unrepresented, excluded.length].some(Boolean), analyzerStatus: 'not_provided' };
}

async function analyzedVisit(visit: ReturnType<typeof readVisit>, contains: CatalogContains, analyze: TurnStage) {
    if (visit.patientIdentityStatus !== 'established') return { analyzerStatus: 'rejected_subject' };
    const { data } = z.array(scribeFactCandidate).max(MAX_VOICE_CANDIDATES).safeParse(await analyze(structuredClone(visit.turns)));
    if (!data) return { analyzerStatus: 'rejected_output' };
    const suggested = data.map((item): Proposal => ({ ...item, origin: 'analyzer' }));
    const proposals = distinct([...visit.proposals, ...suggested]);
    const rejection = suggested.map(item => rejectionOf(item, { ...visit, proposals })).find(Boolean);
    if (rejection) return { analyzerStatus: rejection };
    const admitted = suggested.every(({ value }) => admitsFact(value, 'recorded_visit', contains));
    return admitted ? { analyzerStatus: 'accepted', proposals } : { analyzerStatus: 'rejected_evidence' };
}

export async function runScribePipeline<Captured>({ capture, transcribe, diarize = () => [], analyze }: ScribeStages<Captured>, context: ScribeContext) {
    const stageLatenciesMs = { capture: 0, transcription: 0, diarization: 0, analysis: 0, proposals: 0 };
    const timed = async <T>(stage: keyof typeof stageLatenciesMs, work: () => Awaitable<T>, startedAt = performance.now()) => {
        const result = await work();
        stageLatenciesMs[stage] += performance.now() - startedAt;
        return result;
    };
    const captured = await timed('capture', capture);
    const transcribed = await timed('transcription', async () => scribeTurns.parse(await transcribe(captured)));
    const spoken = await timed('diarization', async () => diarized(transcribed, await diarize(structuredClone(transcribed))));
    const visit = await timed('analysis', () => readVisit(spoken, context));
    const verdict = analyze && await timed('analysis', () => analyzedVisit(visit, context.contains, analyze).catch(() => ({ analyzerStatus: 'failed' })));
    return { ...await timed('proposals', () => scribeProposalBatch.parse({ schemaVersion: SCRIBE_PIPELINE_SCHEMA_VERSION, ...visit, ...verdict,
        dayOffset: context.dayOffset, stageLatenciesMs,
        capture: { venue: 'local_process', egress: 'none', audioRetainedOnCloud: false }, reviewRequired: true, apply: 'none', clinicalWrites: 0 })), stageLatenciesMs };
}
