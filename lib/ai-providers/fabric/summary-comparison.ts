import { summarySection, type PatientSummary, type SummaryRow, type SummarySectionId, type SummarySource } from '../../patient-summary';
import { serializePatientSummaryContext } from '../../patient-summary-context';
import { patientSummarySourceSignature } from '../../patient-summary-signature';
import { normalizeComparableText } from '../../domain/documents/document-evidence-pack';
import { buildPatientSummarySynthesisRequest, PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA } from '../../patient-summary-synthesis-contract';
import { patientSummarySynthesisIsCurrent, shownSynthesisSentences, verifyPatientSummarySynthesis, type VerifiedSynthesisSentence } from '../../patient-summary-synthesis-verifier';
import type { FabricProvenanceRecord, FabricResolutionReceipt } from './contract';
import type { PatientSummarySynthesisOperationOutcome } from './patient-summary-synthesis-operation';

export type SummaryRowState = Readonly<{ label: string; title: string; detail: string | null; date: string | null; outOfRange: boolean; sources: readonly SummarySource[] }>;
export type SummaryDelta = Readonly<{ key: string; change: 'added' | 'removed' | 'changed'; before: SummaryRowState | null; after: SummaryRowState | null }>;
const COMPARED_AREAS = ['therapies', 'parameters', 'documents', 'conflicts', 'pending'] as const;
type ComparedArea = (typeof COMPARED_AREAS)[number];
export type PatientSummaryComparison =
    | Readonly<{ status: 'not_comparable'; reason: 'patient_mismatch' | 'moment_mismatch' | 'previous_is_newer' }>
    | (Readonly<{ status: 'compared'; patientId: string; previousReadAt: string; currentReadAt: string; notCompared: readonly ComparedArea[] }>
        & Readonly<Record<ComparedArea, readonly SummaryDelta[]>>);

type ProposalBoundary = Readonly<{ reviewRequired: true; apply: 'none'; clinicalWrites: 0 }>;
type ProposalTrace = Readonly<{ receipt: FabricResolutionReceipt; provenance: FabricProvenanceRecord }>;
type WithheldReason = 'not_requested' | Exclude<PatientSummarySynthesisOperationOutcome['kind'], 'verified'>
    | 'receipt_mismatch' | 'summary_changed' | 'verification_mismatch' | 'conflict_not_preserved' | 'no_verified_sentences';
export type SummaryAiProposal = ProposalBoundary & (
    | (ProposalTrace & Readonly<{ status: 'available'; conflictsPreserved: true; sentences: readonly VerifiedSynthesisSentence[] }>)
    | (Partial<ProposalTrace> & Readonly<{ status: 'rejected' | 'unavailable'; reason: WithheldReason }>)
);
export type OrchestratedSummary = Readonly<{
    deterministicBaseline: PatientSummary; comparison: PatientSummaryComparison | null; elapsedDeterministicMs: number; aiProposal: SummaryAiProposal;
}>;

const STATE_FIELDS = ['label', 'title', 'detail', 'date', 'outOfRange'];
const BOUNDARY: ProposalBoundary = { reviewRequired: true, apply: 'none', clinicalWrites: 0 };
const AREAS: Readonly<Record<ComparedArea, Readonly<{ sections: readonly SummarySectionId[]; kind?: SummaryRow['kind']; reads: readonly string[] }>>> = {
    therapies: { sections: ['da_sapere'], kind: 'therapy', reads: ['therapies'] },
    parameters: { sections: ['risultati'], kind: 'latest_value', reads: ['observations'] },
    documents: { sections: ['cambiato', 'documento', 'documenti'], kind: 'document', reads: ['attachments', 'entries'] },
    conflicts: { sections: ['da_chiarire'], reads: ['therapies', 'attachments', 'diagnoses'] },
    pending: { sections: ['in_sospeso'], reads: ['therapies', 'observations', 'checkups', 'service_prescriptions', 'attachments'] },
};

function rowState(row: SummaryRow | undefined): SummaryRowState | null {
    return row ? { label: row.label, title: row.title, detail: row.detail ?? null, date: row.date?.toISOString() ?? null, outOfRange: Boolean(row.flag), sources: row.sources } : null;
}

function areaRows(summary: PatientSummary, area: ComparedArea): ReadonlyMap<string, SummaryRow> {
    const { sections, kind } = AREAS[area];
    return new Map(sections.flatMap(id => summarySection(summary, id).rows).filter(row => !kind || row.kind === kind).map(row => [row.key, row]));
}

function areaDeltas(previous: PatientSummary, current: PatientSummary, area: ComparedArea): SummaryDelta[] {
    const before = areaRows(previous, area), after = areaRows(current, area);
    const deltas = [...new Set([...before.keys(), ...after.keys()])].map(key => ({ key, before: rowState(before.get(key)), after: rowState(after.get(key)) }))
        .filter(item => JSON.stringify(item.before, STATE_FIELDS) !== JSON.stringify(item.after, STATE_FIELDS))
        .map((item): SummaryDelta => ({ ...item, change: !item.before ? 'added' : !item.after ? 'removed' : 'changed' }));
    const usesChangedWindow = current.sections.some(section => section.id === 'cambiato');
    return area !== 'documents' || !usesChangedWindow ? deltas
        : deltas.filter(({ key }) => after.get(key)?.dates.every(date => date.role !== 'arrivato' || date.at > previous.readAt));
}

function sameMoment(previous: PatientSummary['moment'], current: PatientSummary['moment']): boolean {
    if (previous.kind !== current.kind) return false;
    return previous.kind !== 'new_document' || (current.kind === 'new_document' && previous.attachmentId === current.attachmentId);
}

export function comparePatientSummaries(previous: PatientSummary, current: PatientSummary): PatientSummaryComparison {
    const mismatch = ([
        ['patient_mismatch', previous.patientId !== current.patientId],
        ['moment_mismatch', !sameMoment(previous.moment, current.moment)],
        ['previous_is_newer', !Number.isFinite(previous.readAt.getTime()) || !Number.isFinite(current.readAt.getTime()) || previous.readAt > current.readAt],
    ] as const).find(([, applies]) => applies);
    if (mismatch) return { status: 'not_comparable', reason: mismatch[0] };
    const unread = new Set([previous, current].flatMap(summary => summarySection(summary, 'mancanti').rows.map(row => row.key)));
    const shown = new Set(current.sections.map(section => section.id));
    const unreadable = COMPARED_AREAS.filter(area => AREAS[area].reads.some(table => unread.has(`missing:unread:${table}`)) || !AREAS[area].sections.some(id => shown.has(id)));
    const arrivalsHidden = COMPARED_AREAS.filter(area => area === 'documents' && shown.has('cambiato') && !(current.lastVisit && current.lastVisit.date <= previous.readAt));
    const notCompared = [...new Set([...unreadable, ...arrivalsHidden])];
    const deltas = (area: ComparedArea) => notCompared.includes(area) ? [] : areaDeltas(previous, current, area);
    return {
        status: 'compared', patientId: current.patientId, previousReadAt: previous.readAt.toISOString(), currentReadAt: current.readAt.toISOString(),
        notCompared,
        therapies: deltas('therapies'), parameters: deltas('parameters'), documents: deltas('documents'), conflicts: deltas('conflicts'), pending: deltas('pending'),
    };
}

const CONFLICT_DETAIL = /^in scheda: ([^]*?) · nel documento «[^]*»: ([^]*)$/u;
const fold = (value: string) => normalizeComparableText(value.normalize('NFD').replace(/\p{M}/gu, '').replace(/(?<=\d)[.,](?=\d)/gu, 'x'));
const termsOf = (value: string) => fold(value).split(' ').filter(term => /\d|.{4}/u.test(term));
const NEGATED_STATE = /\b(?:non|mai|ne|nessun\w*)\b(?:\s+\w+){0,4}?\s+((?:in )?uso|in corso|stop|(?:da verific|attiv|prosegu|assum|assunt|prend|confermat|sospes|interrott|smess|conclus|terminat|finit|completat|incert|dubbi|chiarir|esclus|negat)\w*)\b/gu;
const DENIAL = /\b(?:non|mai|ne|nessun\w*|assent\w*|manca\w*)\b/u;
const UNUSED = 'non(?:(?:in )?uso|in corso|(?:attiv|prosegu|assum|assunt|prend)\\w*)';
const CONFLICT_STATES: readonly (readonly [RegExp, RegExp])[] = [
    [/\bin corso\b/u, /\b(?:in corso|(?:attiv|prosegu|assum|assunt|prend)\w*)\b/u],
    [/\bda\s+verific\w*\b/u, /\b(?:da\s+verific|incert|dubbi|nonconfermat|chiarir)\w*\b/u],
    [/\bnon ?in uso\b/u, new RegExp(`\\b(?:${UNUSED}|(?:sospes|interrott|negat)\\w*)\\b`, 'u')],
    [/\bsospes\w*\b/u, new RegExp(`\\b(?:${UNUSED}|stop|(?:sospes|interrott|smess)\\w*)\\b`, 'u')],
    [/\bconclus\w*\b/u, /\b(?:conclus|terminat|finit|completat|sospes)\w*\b/u],
    [/\besclus\w*\b/u, /\b(?:esclus|negat|nonconfermat)\w*\b/u],
];
const SOURCE_MARK = /(?<!\p{L})((?:sched[ae]|registrat\p{L}*(?!\s+(?:in|da|ne\p{L}*|dal\p{L}*)\s)|document(?:[oi]|azione)|refert[oi]|letter[ae])(?!\p{L}))/iu;
const RECORD_MARK = /^(?:sched|registrat)/iu;
const CLAUSE_BREAK = /[,.](?!\d)|[;:()\n]|(?<!\p{L})(?:ed?|ma|mentre|invece|però|contro)(?![\p{L}'’])/iu;
const MARK_LEAD = /(?<!\p{L})(?:in|il|la|secondo|da|[dns]\p{L}{0,2}l(?:la)?)\s*$/iu;
const CONTRADICTING_STATES = CONFLICT_STATES.slice(2);
const statesOf = (value: string) => CONFLICT_STATES.filter(([source]) => source.test(fold(value)));

function splitGap(gap: string): readonly [string, string] {
    const body = gap.replace(MARK_LEAD, '').trimEnd(), closing = body.split(CLAUSE_BREAK).at(-1) === '';
    const at = closing ? gap.length : Math.max(0, gap.search(CLAUSE_BREAK));
    return [gap.slice(0, at), gap.slice(at)];
}

function sourceClauses(text: string, title: string): readonly [string, string] {
    const parts = text.normalize('NFC').split(SOURCE_MARK);
    const gaps = parts.map(splitGap).with(0, ['', parts[0] ?? '']).with(-1, [parts.at(-1) ?? '', '']);
    const clause = (recorded: boolean) => parts.flatMap((mark, index) => index % 2 === 1 && RECORD_MARK.test(mark) === recorded ? [gaps[index - 1]?.[1], gaps[index + 1]?.[0]] : [])
        .join('\n').split(CLAUSE_BREAK).map(fold).join(' | ')
        .replace(/\bnon (?=(\w+))/gu, (negation, next: string) => fold(title).includes(negation + next) ? '' : negation).replace(NEGATED_STATE, ' non$1 ');
    return [clause(true), clause(false)];
}

function statesSide(clause: string, side: string, other: string, requireState: boolean): boolean {
    const words = termsOf(clause), ownTerms = termsOf(side), shared = termsOf(other), own = ownTerms.filter(term => !shared.includes(term));
    const claimed = statesOf(side), disputed = statesOf(other).filter(state => !claimed.includes(state));
    const unclaimed = claimed.reduce((text, [, synonyms]) => text.split(synonyms).join(' '), clause);
    const contradictions = [DENIAL, ...disputed.map(([source]) => source)].some(pattern => pattern.test(clause))
        || [...CONTRADICTING_STATES.filter(state => !claimed.includes(state)), ...disputed].some(([, synonyms]) => synonyms.test(unclaimed));
    if (contradictions || shared.some(term => /\d/u.test(term) && !ownTerms.includes(term) && words.includes(term))) return false;
    const numbers = shared.some(term => /\d/u.test(term)) ? own.filter(term => /\d/u.test(term)) : [];
    const ownStates = requireState ? claimed.filter(state => !statesOf(other).includes(state)) : [];
    if (numbers.length || ownStates.length) return numbers.every(term => words.includes(term)) && ownStates.every(([, synonyms]) => synonyms.test(clause));
    return own.some(term => words.some(word => word.slice(0, 5) === term.slice(0, 5)));
}

function preservesConflict(row: SummaryRow, citing: readonly VerifiedSynthesisSentence[]): boolean {
    const [, recorded = '', documented = ''] = CONFLICT_DETAIL.exec(String(row.detail)) ?? [], record = row.label === 'Problema' ? row.title : recorded;
    const [recordClause, documentClause] = sourceClauses(citing.map(item => item.text).join('\n'), row.title), documentHasState = statesOf(documented).length > 0;
    return statesSide(recordClause, record, documented, documentHasState && statesOf(recorded).length > 0)
        && statesSide(documentClause, documented, record, documentHasState);
}

function gateProposal(summary: PatientSummary, outcome: PatientSummarySynthesisOperationOutcome | Readonly<{ kind: 'not_requested' }> = { kind: 'not_requested' }): SummaryAiProposal {
    const trace = 'receipt' in outcome ? { receipt: outcome.receipt, provenance: outcome.provenance } : {};
    if (outcome.kind !== 'verified') return { ...BOUNDARY, ...trace, status: outcome.kind === 'response_invalid' ? 'rejected' : 'unavailable', reason: outcome.kind };
    const { verification, receipt, provenance, request: { limits } } = outcome, context = serializePatientSummaryContext(summary), signature = patientSummarySourceSignature(context);
    const sentences = shownSynthesisSentences(verification, signature);
    const built = buildPatientSummarySynthesisRequest(context, { sourceSignature: signature, moment: 'chart_opening', limits });
    const verified = built.kind === 'request' && verifyPatientSummarySynthesis({
        request: built.request, currentSignature: signature,
        response: { schemaVersion: PATIENT_SUMMARY_SYNTHESIS_RESPONSE_SCHEMA, abstention: verification.abstention, sentences: verification.sentences, declaredMissing: [] },
    });
    const conflicts = context.lines.filter(line => line.kind === 'conflict');
    const preserved = summarySection(summary, 'da_chiarire').rows.every((row, index) => preservesConflict(row, sentences.filter(sentence => sentence.lines.includes(Number(conflicts[index]?.number)))));
    const receiptValid = [
        receipt.schemaVersion === 'mediflow.ai.fabric-resolution.v1',
        receipt.capability === 'patient_summary_synthesis',
        receipt.venue === 'local_process',
        receipt.egressProfile.id === 'local_only',
        receipt.egressProfile.egress === 'none',
        receipt.fallbackCount === 0,
        provenance.receipt === receipt,
        outcome.request.moment === 'chart_opening',
        summary.moment.kind === outcome.request.moment,
    ].every(Boolean);
    const checks: readonly (readonly [boolean, WithheldReason])[] = [
        [receiptValid, 'receipt_mismatch'],
        [patientSummarySynthesisIsCurrent(verification, signature), 'summary_changed'],
        [verified && JSON.stringify(verified.sentences) === JSON.stringify(verification.sentences), 'verification_mismatch'],
        [preserved, 'conflict_not_preserved'],
        [verification.abstention === 'none' && sentences.length > 0, 'no_verified_sentences'],
    ];
    const failed = checks.find(([passed]) => !passed);
    return failed ? { ...BOUNDARY, receipt, provenance, status: 'rejected', reason: failed[1] } : { ...BOUNDARY, receipt, provenance, status: 'available', conflictsPreserved: true, sentences };
}

export function orchestrateSummaryWithProposal({ summary, previousSummary, synthesis }: Readonly<{
    summary: PatientSummary; previousSummary?: PatientSummary; synthesis?: PatientSummarySynthesisOperationOutcome;
}>): OrchestratedSummary {
    const started = performance.now(), comparison = previousSummary ? comparePatientSummaries(previousSummary, summary) : null;
    const elapsedDeterministicMs = performance.now() - started;
    return { deterministicBaseline: summary, comparison, elapsedDeterministicMs, aiProposal: gateProposal(summary, synthesis) };
}
