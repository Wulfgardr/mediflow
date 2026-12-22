import { z } from 'zod';

export const AGENT_PATIENT_CONTEXT_SCHEMA = 'mediflow.agent_patient_context.v2' as const;
export const AGENT_PATIENT_CONTEXT_TTL_MS = 24 * 60 * 60 * 1000;
export const AGENT_PATIENT_CONTEXT_MAX_BYTES = 128 * 1024;

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/u;
const IDENTITY_VALUE_LIMIT = 256;

const cleaned = (value: string, max: number) => value.replace(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/gu, '').trim().slice(0, max);
const isoDay = (value: string) => value.trim().slice(0, 10);

const text = (max: number) => z.string().transform(value => cleaned(value, max)).refine(value => value !== '');
const optionalText = (max: number) => z.unknown().transform(value => (typeof value === 'string' && cleaned(value, max)) || undefined).optional();
const date = z.string().transform(isoDay).refine(value => ISO_DATE_RE.test(value));
const optionalDate = z.unknown().transform(value => (typeof value === 'string' && ISO_DATE_RE.test(isoDay(value)) && isoDay(value)) || undefined).optional();

const agentPatientContextInput = z.strictObject({
    patient: z.strictObject({ isAdi: z.boolean().optional() }),
    diagnoses: z.array(z.object({ attestation: optionalText(80), description: text(300), code: optionalText(40), system: optionalText(24), date: optionalDate })).max(50),
    therapies: z.array(z.object({
        attestation: optionalText(80), drugName: text(200), dosage: text(300), status: z.enum(['active', 'suspended', 'completed']),
        activePrinciple: optionalText(200), startDate: optionalDate,
    })).max(60),
    exemptions: z.array(z.object({ code: text(40) })).max(30),
    allergies: z.array(z.object({ attestation: optionalText(80), substance: text(200), reaction: optionalText(200), severity: optionalText(60) })).max(30),
    observations: z.array(z.object({
        display: text(160), value: text(80), unit: text(40), code: optionalText(40), observedAt: optionalDate,
    })).max(60),
    recentNotes: z.array(z.object({ date, text: text(4000), title: optionalText(200) })).max(10),
    openCheckups: z.array(z.object({ title: text(240), status: optionalText(40) })).max(30),
}).refine(context => new TextEncoder().encode(JSON.stringify(context)).byteLength <= AGENT_PATIENT_CONTEXT_MAX_BYTES);

export type AgentPatientContextInput = z.output<typeof agentPatientContextInput>;

export type AgentPatientContextEnvelope = Omit<AgentPatientContextInput, 'patient'> & {
    patient: AgentPatientContextInput['patient'] & { cfHash: string };
    schema: typeof AGENT_PATIENT_CONTEXT_SCHEMA;
    exportedAt: number;
    expiresAt: number;
};

export function parseAgentPatientContextInput(value: unknown): AgentPatientContextInput | null {
    const parsed = agentPatientContextInput.safeParse(value);
    return parsed.success ? parsed.data : null;
}

const identityValue = z.string().max(IDENTITY_VALUE_LIMIT);

const agentPatientContextIdentity = z.strictObject({
    firstName: identityValue,
    lastName: identityValue,
    taxCode: identityValue,
    birthDate: identityValue.nullable(),
    address: identityValue.nullable(),
    phone: identityValue.nullable(),
    caregiver: identityValue.nullable(),
});

export type AgentPatientContextIdentity = z.output<typeof agentPatientContextIdentity>;

export type AgentPatientContextDraft = {
    context: AgentPatientContextInput;
    sourceTaxCode: string;
};

export type AgentPatientContextRequest = AgentPatientContextDraft & {
    identity: AgentPatientContextIdentity;
};

const agentPatientContextRequest = z.strictObject({
    context: agentPatientContextInput,
    identity: agentPatientContextIdentity,
    sourceTaxCode: identityValue.transform(normalizeAgentPatientTaxCode),
}).refine(request => /[A-Z0-9]{4}$/u.test(request.sourceTaxCode)
    && request.sourceTaxCode === normalizeAgentPatientTaxCode(request.identity.taxCode));

export function parseAgentPatientContextRequest(value: unknown): AgentPatientContextRequest | null {
    const parsed = agentPatientContextRequest.safeParse(value);
    return parsed.success ? parsed.data : null;
}

export function normalizeAgentPatientTaxCode(value: string): string {
    return value.replace(/\s+/gu, '').toUpperCase();
}

export function sealAgentPatientContextEnvelope(
    input: AgentPatientContextInput,
    patientReference: string,
    nowMs = Date.now(),
): AgentPatientContextEnvelope {
    return {
        schema: AGENT_PATIENT_CONTEXT_SCHEMA,
        exportedAt: nowMs,
        expiresAt: nowMs + AGENT_PATIENT_CONTEXT_TTL_MS,
        ...input,
        patient: { cfHash: patientReference, ...(input.patient.isAdi === undefined ? {} : { isAdi: input.patient.isAdi }) },
    };
}
