import { z } from 'zod';
import { dateInputSchema } from './api-schemas/common';
import { visitTherapySchema, validReport } from './api-schemas/clinical-writes';
import { servicePrescriptionCreateSchema } from './api-schemas/prescriptions';
import type { AgentCassette } from './agent-cassette-contract';
import { isAgentId } from './agent-cassette-crypto';
import { clinicalContentAllowed } from './agent-mandate-contract';

export type AgentCassetteIndexEntry = Pick<AgentCassette, 'id' | 'archiveGeneration' | 'status' | 'revision' | 'depositedAt'>;
export type AgentCassetteIndexPage = { visits: AgentCassetteIndexEntry[]; next: string | null };
export type AgentCassetteReviewStatus = { reviewBlock?: 'deposit_unverified'; agentDisconnected?: true; desktopChat?: true };
export type IncomingAgentCassette = AgentCassette & AgentCassetteReviewStatus & { recipientIds?: string[]; recipientCheck?: number; recipientCodeKept?: boolean; appliedItemIds: string[]; discardedItemIds?: string[]; correctedItemIds?: string[]; applications?: Array<Pick<AgentApplicationReceipt, 'eventId' | 'patientVersion' | 'applicationDigest' | 'itemCount'>> };

const sealed = z.string().regex(/^ENC:[A-Za-z0-9+/]+=*:[A-Za-z0-9+/]+=*$/u);
const noteValues = z.object({ title: sealed, content: sealed, date: dateInputSchema, metadata: sealed }).strict();
const id = z.string().refine(isAgentId);
export const newAgentPatientSchema = z.object({
    ambulatoryId: z.string().min(1).max(256),
    firstName: z.string().trim().min(1).max(120),
    lastName: z.string().trim().min(1).max(120),
    taxCode: z.string().trim().toUpperCase().regex(/^(?:[A-Z0-9]{16})?$/u),
    birthDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable(),
    namesakes: z.array(z.string().min(3).max(280)).max(256).optional(),
    birthYear: z.number().int().optional(),
}).strict();
export type NewAgentPatient = z.output<typeof newAgentPatientSchema>;
export const agentApplicationItemSchema = z.discriminatedUnion('kind', [
    z.object({ id, kind: z.literal('note'), values: noteValues }).strict(),
    z.object({ id, kind: z.literal('transcription'), values: noteValues }).strict(),
    z.object({ id, kind: z.literal('pdf'), values: z.object({ name: sealed, size: z.number().int().positive(),
        data: z.string().regex(/^ENC2:/u) }).strict() }).strict(),
    z.object({ id, kind: z.literal('therapy'), values: visitTherapySchema,
        therapyTarget: z.object({ therapyId: z.string().min(1), expectedVersion: z.number().int().positive() }).strict().optional(),
        inRecord: z.literal(true).optional() }).strict()
        .refine(item => item.therapyTarget && item.values.status === 'suspended' || validReport(item.values)),
    z.object({ id, kind: z.literal('service'), values: servicePrescriptionCreateSchema.omit({ id: true, patientId: true }).extend({
        lineItems: z.array(z.object({ serviceName: sealed }).strict()).max(128).default([]),
    }).strict() }).strict(),
    z.object({ id, kind: z.literal('allergy'), values: z.object({ allergies: sealed.optional() }).strict() }).strict(),
    z.object({ id, kind: z.literal('diagnosis'), values: z.object({ diagnoses: sealed.optional() }).strict() }).strict(),
    z.object({ id, kind: z.literal('exemption'), values: z.object({ exemptions: sealed.optional() }).strict() }).strict(),
    z.object({ id, kind: z.literal('observation'), values: z.object({ codeSystem: z.string().min(1).max(128), code: z.string().min(1).max(128),
        display: z.string().min(1).max(4096), unitSystem: z.string().min(1).max(128), unitCode: z.string().min(1).max(128),
        value: z.string().min(1).max(4096), observedAt: dateInputSchema,
        refLow: z.string().max(4096).nullable().optional(), refHigh: z.string().max(4096).nullable().optional(), refText: z.string().max(4096).nullable().optional(), notes: sealed }).strict() }).strict(),
    z.object({ id, kind: z.literal('checkup'), values: z.object({ title: z.string().trim().min(1).max(256), date: dateInputSchema, notes: sealed }).strict() }).strict(),
]);
export const AGENT_PLAN_VERSION = 2;
const applicationFields = z.object({ planVersion: z.literal(AGENT_PLAN_VERSION), visitId: id, phase: z.literal('review'), patientId: z.string().min(1).max(256),
    expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 129), cassetteRevision: z.number().int().positive(),
    items: z.array(agentApplicationItemSchema).min(1).max(128),
}).strict();
const uniqueItems = (value: { items: Array<{ id: string }> }) => new Set(value.items.map(item => item.id)).size === value.items.length;
export const agentApplicationSchema = applicationFields.refine(uniqueItems);
export const AGENT_CHART_CHANGED = 'La scheda è cambiata. Rileggi la visita.';
export const AGENT_ITEM_DECISIONS = ['keep', 'correct', 'discard'] as const;
const recipientCheckedAt = z.number().int().positive().optional();
export const reviewedAgentApplicationSchema = applicationFields.extend({
    recipientCheckedAt,
    items: z.array(agentApplicationItemSchema).max(128),
    applicationId: id.optional(),
    deferredItemIds: z.array(id).max(128).optional(),
    newPatient: newAgentPatientSchema.optional(),
    decisions: z.array(z.object({ itemId: id, decision: z.enum(AGENT_ITEM_DECISIONS) }).strict()).min(1).max(128).optional(),
}).refine(uniqueItems).refine(value => Boolean(value.applicationId) === Boolean(value.deferredItemIds))
    .refine(value => value.decisions ? ((value.newPatient || value.applicationId)
    && new Set(value.decisions.map(decision => decision.itemId)).size === value.decisions.length
    && value.decisions.every(decision => (decision.decision !== 'discard') === value.items.some(item => item.id === decision.itemId))) : value.items.length > 0);
export type ReviewedAgentApplicationInput = z.input<typeof reviewedAgentApplicationSchema>;
export type AgentApplicationInput = z.input<typeof agentApplicationSchema>;
export type AgentApplication = z.output<typeof agentApplicationSchema>;
export const agentProfileFields = { diagnosis: 'diagnoses', allergy: 'allergies', exemption: 'exemptions' } as const;
export const isProfileKind = (kind: string): kind is keyof typeof agentProfileFields => Object.hasOwn(agentProfileFields, kind);
export const agentStructuredKind = (kind: string) => !['note', 'transcription', 'pdf'].includes(kind);
export const agentCassetteConfirmsNatively = (cassette: Pick<AgentCassette, 'modelProvider' | 'allowsClinicalEgress'>) =>
    clinicalContentAllowed(cassette.modelProvider, cassette.allowsClinicalEgress);
export const applicationProof = z.object({ eventId: id, patientVersion: z.number().int().positive(), applicationDigest: z.string().length(64), itemCount: z.number().int().nonnegative() });
export type AgentApplicationReceipt = { visitId: string; phase: 'review'; status: 'applied'; eventId: string; itemCount: number;
    patientVersion: number; applicationDigest: string | null; modelProvider: string; allowsClinicalEgress: boolean; discardedItemCount?: number };
export type AgentItemDecision = typeof AGENT_ITEM_DECISIONS[number];
const decisionTarget = { visitId: id, cassetteRevision: z.number().int().positive() };
export const agentItemDecisionSchema = z.discriminatedUnion('decision', [
    z.object({ ...decisionTarget, decision: z.literal('discard'), itemId: id,
        kind: z.enum(['note', 'transcription', 'pdf', 'therapy', 'service', 'diagnosis', 'exemption', 'observation', 'checkup', 'allergy']) }).strict(),
    z.object({ ...decisionTarget, recipientCheckedAt, decision: z.enum(['keep', 'correct']), patientId: z.string().min(1).max(256),
        expectedVersion: z.number().int().positive().max(Number.MAX_SAFE_INTEGER - 2), item: agentApplicationItemSchema }).strict(),
]);
export type AgentItemDecisionInput = z.input<typeof agentItemDecisionSchema>;
export type AgentVisitDecisionState = 'pending' | 'partial' | 'applied' | 'decided';
export type AgentItemDecisionReceipt = { visitId: string; itemId: string; decision: AgentItemDecision; status: 'decided'; eventId: string;
    patientVersion: number | null; visitState: AgentVisitDecisionState };

export const agentVisitDiscardSchema = z.object({ ...decisionTarget, decision: z.literal('discard_visit') }).strict();
export type AgentVisitDiscardReceipt = { visitId: string; status: 'discarded'; eventId: string };
