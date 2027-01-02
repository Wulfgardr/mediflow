import { isRecord } from '../../is-record';
import { DETERMINISTIC_CAPABILITY_IDS, GENERATIVE_CAPABILITY_IDS, type FabricCapabilityId } from './contract';

export const CLINICAL_INTERACTION_SCHEMA_VERSION = 'mediflow.ai.clinical-interaction.v1' as const;

export type ClinicalUncertainty = Readonly<{
    level: 'high' | 'medium' | 'low';
    source: 'declared' | 'degraded_default';
}>;

export type InputCompleteness = Readonly<{
    unreadableFields: readonly string[];
    missingFields: readonly string[];
}>;

export type PendingWorkRef = Readonly<{
    kind: 'results_pending' | 'series_stalled' | 'ocr_pending' | 'manual_review';
    sourceRef: Readonly<{
        type: string;
        id: string | null;
    }>;
}>;

export const CLINICAL_REVIEW_STATES = Object.freeze([
    'pending',
    'clarification_requested',
    'previewed',
    'accepted',
    'rejected',
    'superseded',
] as const);

export type ClinicalReviewState = (typeof CLINICAL_REVIEW_STATES)[number];

export type ClinicalReviewEvent = Readonly<{
    type: 'request_clarification' | 'preview' | 'accept' | 'reject' | 'supersede';
    actor: 'physician' | 'application';
    uncertaintyAcknowledged?: boolean;
}>;

export type ClinicalInteractionErrorCode =
    | 'proposal_invalid'
    | 'completeness_invalid'
    | 'actor_forbidden'
    | 'transition_invalid'
    | 'uncertainty_not_acknowledged'
    | 'provenance_missing';

export class ClinicalInteractionError extends Error {
    constructor(public readonly code: ClinicalInteractionErrorCode) {
        super(`Clinical interaction rejected: ${code}`);
        this.name = 'ClinicalInteractionError';
    }
}

export type ClinicalProposal = Readonly<{
    schemaVersion: typeof CLINICAL_INTERACTION_SCHEMA_VERSION;
    capability: FabricCapabilityId;
    provenanceRef: string | null;
    uncertainty: ClinicalUncertainty;
    completeness: InputCompleteness;
    pendingWork: readonly PendingWorkRef[];
    review: ClinicalReviewState;
}>;

export type ClinicalProposalInput = Readonly<{
    schemaVersion?: unknown;
    capability: unknown;
    provenanceRef: unknown;
    uncertainty: unknown;
    completeness: unknown;
    pendingWork: readonly unknown[];
    review?: unknown;
}>;

const CAPABILITY_IDS = Object.freeze([...GENERATIVE_CAPABILITY_IDS, ...DETERMINISTIC_CAPABILITY_IDS]);
const UNCERTAINTY_LEVELS = Object.freeze(['high', 'medium', 'low'] as const);
const PENDING_WORK_KINDS = Object.freeze(['results_pending', 'series_stalled', 'ocr_pending', 'manual_review'] as const);
const OPEN_STATES: readonly ClinicalReviewState[] = Object.freeze(['pending', 'clarification_requested', 'previewed'] as const);
const ACTORS: readonly ClinicalReviewEvent['actor'][] = Object.freeze(['physician', 'application'] as const);
const TRANSITIONS: ReadonlyMap<unknown, Readonly<{
    from: readonly ClinicalReviewState[]; review: ClinicalReviewState; actors: readonly ClinicalReviewEvent['actor'][];
}>> = new Map([
    ['request_clarification', { from: ['pending'], review: 'clarification_requested', actors: ACTORS }],
    ['preview', { from: ['pending', 'clarification_requested'], review: 'previewed', actors: ['physician'] }],
    ['accept', { from: ['previewed'], review: 'accepted', actors: ['physician'] }],
    ['reject', { from: OPEN_STATES, review: 'rejected', actors: ['physician'] }],
    ['supersede', { from: OPEN_STATES, review: 'superseded', actors: ['application'] }],
]);

function reject(code: ClinicalInteractionErrorCode): never {
    throw new ClinicalInteractionError(code);
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

export function declareUncertainty(value: unknown): ClinicalUncertainty {
    const declared = typeof value === 'string' ? value.trim().toLowerCase() : '';
    const level = UNCERTAINTY_LEVELS.find(item => item === declared);
    return Object.freeze(level ? { level, source: 'declared' } : { level: 'low', source: 'degraded_default' });
}

function fieldNames(raw: unknown): readonly string[] {
    if (!Array.isArray(raw)) return reject('completeness_invalid');
    return Object.freeze(Array.from<unknown, string>(raw, field => isNonEmptyString(field) ? field.trim() : reject('completeness_invalid')));
}

export function buildInputCompleteness(input: unknown): InputCompleteness {
    if (!isRecord(input)) return reject('completeness_invalid');
    const unreadableFields = fieldNames(input.unreadableFields);
    const missingFields = fieldNames(input.missingFields);
    const distinct = new Set([...unreadableFields, ...missingFields]);
    if (distinct.size !== unreadableFields.length + missingFields.length) return reject('completeness_invalid');
    return Object.freeze({ unreadableFields, missingFields });
}

function freezeUncertainty(value: unknown): ClinicalUncertainty {
    if (!isRecord(value)) return reject('proposal_invalid');
    const level = UNCERTAINTY_LEVELS.find(item => item === value.level);
    if (level && value.source === 'declared') return Object.freeze({ level, source: 'declared' });
    if (level === 'low' && value.source === 'degraded_default') return Object.freeze({ level, source: 'degraded_default' });
    return reject('proposal_invalid');
}

function freezePendingWork(value: unknown): readonly PendingWorkRef[] {
    if (!Array.isArray(value)) return reject('proposal_invalid');
    return Object.freeze(Array.from<unknown, PendingWorkRef>(value, item => {
        if (!isRecord(item) || !isRecord(item.sourceRef)) return reject('proposal_invalid');
        const kind = PENDING_WORK_KINDS.find(known => known === item.kind);
        const { type, id } = item.sourceRef;
        if (!kind || !isNonEmptyString(type) || (id !== null && typeof id !== 'string')) return reject('proposal_invalid');
        return Object.freeze({ kind, sourceRef: Object.freeze({ type, id }) });
    }));
}

export function createClinicalProposal(input: ClinicalProposalInput): ClinicalProposal {
    if (!isRecord(input)) return reject('proposal_invalid');
    const { schemaVersion = CLINICAL_INTERACTION_SCHEMA_VERSION, provenanceRef, review = 'pending' } = input;
    const capability = CAPABILITY_IDS.find(id => id === input.capability);
    if (!capability || schemaVersion !== CLINICAL_INTERACTION_SCHEMA_VERSION || review !== 'pending'
        || (provenanceRef !== null && !isNonEmptyString(provenanceRef))) return reject('proposal_invalid');
    return Object.freeze({
        schemaVersion,
        capability,
        provenanceRef,
        uncertainty: freezeUncertainty(input.uncertainty),
        completeness: buildInputCompleteness(input.completeness),
        pendingWork: freezePendingWork(input.pendingWork),
        review,
    });
}

export function advanceClinicalReview(proposal: ClinicalProposal, event: ClinicalReviewEvent): ClinicalProposal {
    const transition = TRANSITIONS.get(event.type);
    if (!transition?.from.includes(proposal.review)) return reject('transition_invalid');
    if (!transition.actors.includes(event.actor)) return reject('actor_forbidden');
    if (transition.review === 'accepted') {
        if (event.uncertaintyAcknowledged !== true) return reject('uncertainty_not_acknowledged');
        if (!isNonEmptyString(proposal.provenanceRef)) return reject('provenance_missing');
    }
    return Object.freeze({ ...proposal, review: transition.review });
}
