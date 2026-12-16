import { z } from 'zod';

export const CONFIRMATION_MS = 30_000;
export const MAX_FACTS = 100;
export const MAX_REPORTERS = 4;
export const MAX_REFINEMENTS = 32;
export const MAX_PROPOSALS = 16;
export const MAX_EVIDENCE = 8;

export const recipient = z.discriminatedUnion('host', [
    z.strictObject({ host: z.literal('claude_desktop'), provider: z.literal('anthropic') }),
    z.strictObject({ host: z.literal('chatgpt_codex_local'), provider: z.literal('openai') }),
]);
export type DesktopRecipient = z.infer<typeof recipient>;

export const DESKTOP_CHANNELS = Object.freeze({
    claude_desktop: Object.freeze({
        recipient: Object.freeze({ host: 'claude_desktop', provider: 'anthropic' } as const),
        scope: 'chat.claude', label: 'Claude Desktop',
    }),
    chatgpt_codex_local: Object.freeze({
        recipient: Object.freeze({ host: 'chatgpt_codex_local', provider: 'openai' } as const),
        scope: 'chat.codex', label: 'Codex in ChatGPT',
    }),
} satisfies { [Host in DesktopRecipient['host']]: { recipient: Extract<DesktopRecipient, { host: Host }>; scope: `chat.${string}`; label: string } });
export const desktopChannels = Object.freeze(Object.values(DESKTOP_CHANNELS));
export const PROPOSAL_OPERATIONS = ['visita.proponi.terapia', 'visita.proponi.controllo', 'visita.proponi.diagnosi'] as const;
export function desktopOperations(channel: typeof desktopChannels[number]) {
    return [channel.scope, 'visita.apri', 'visita.nota', 'visita.chiudi', ...PROPOSAL_OPERATIONS] as const;
}
export const desktopChannelFor = (operations: readonly string[]) => desktopChannels.find(channel => operations.includes(channel.scope));

export const operation = z.enum(['history', 'diagnoses', 'therapies', 'measurements', 'checkups', 'document', 'reviewed_visit', 'recorded_visit']);
export const DESKTOP_SECTIONS = Object.freeze({
    history: 'Storia clinica', diagnoses: 'Diagnosi', therapies: 'Terapie', measurements: 'Misure ed esami', checkups: 'Controlli',
    document: 'Documento', reviewed_visit: 'Visita rivista', recorded_visit: 'Visita registrata',
} satisfies Record<z.infer<typeof operation>, string>);
export const proposalType = z.enum(['visit_note', 'therapy', 'checkup', 'diagnosis']);
export const reporterRole = z.enum(['caregiver', 'clinician']);
export const excludedSegment = z.enum(['tangent', 'third_party', 'interruption', 'phone_call', 'unrepresented']);
export const alias = z.string().regex(/^[a-f0-9]{32}$/u);

const drug = z.string().regex(/^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$/u);
const diagnosis = z.string().regex(/^[A-Z0-9]{4}(?:\.[A-Z0-9]{1,3})?$/u);
const quantity = z.number().min(0).max(10_000).refine(n => Number(n.toFixed(3)) === n);
const doseUnit = z.enum(['mg', 'g', 'ug', 'mL', '[iU]']);

export const fact = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('diagnosis'), icd11: diagnosis, status: z.enum(['present', 'absent', 'uncertain']) }),
    z.strictObject({ kind: z.literal('therapy'), atc: drug, status: z.enum(['active', 'stopped', 'uncertain']),
        dose: quantity.positive().nullable(), unit: doseUnit.nullable() }),
    z.strictObject({ kind: z.literal('measurement'), loinc: z.enum(['8480-6', '8462-4', '8867-4', '59408-5', '8310-5', '29463-7']),
        value: quantity, unit: z.enum(['mm[Hg]', '/min', '%', 'Cel', 'kg']) }),
    z.strictObject({ kind: z.literal('checkup'), status: z.enum(['planned', 'completed', 'cancelled', 'uncertain']) }),
]);

export const relativeDay = z.int().min(-3650).max(365);

const measurementLimits = {
    '8480-6': ['mm[Hg]', 400], '8462-4': ['mm[Hg]', 300], '8867-4': ['/min', 400],
    '59408-5': ['%', 100], '8310-5': ['Cel', 50], '29463-7': ['kg', 700],
} as const;
const sectionKind = { diagnoses: 'diagnosis', therapies: 'therapy', measurements: 'measurement', checkups: 'checkup' } as const;

export function factFitsSection(value: z.infer<typeof fact>, section: z.infer<typeof operation>) {
    if (section !== 'document' && section !== 'history' && section !== 'reviewed_visit' && section !== 'recorded_visit'
        && value.kind !== sectionKind[section]) return false;
    if (value.kind === 'therapy') return (value.dose === null) === (value.unit === null);
    if (value.kind !== 'measurement') return true;
    const [unit, maximum] = measurementLimits[value.loinc];
    return value.unit === unit && value.value <= maximum;
}

const releasedFact = z.strictObject({
    fact: alias, reporters: z.array(z.strictObject({ role: reporterRole, alias })).max(MAX_REPORTERS),
    dayOffset: relativeDay, value: fact,
});

export const clinicalProjection = z.strictObject({
    version: z.literal(1), operation, returnType: proposalType, patient: alias, source: alias, revision: alias,
    coverage: z.enum(['complete', 'partial']), facts: z.array(releasedFact).max(MAX_FACTS),
}).refine(({ operation, facts }) => new Set(facts.map(item => item.fact)).size === facts.length
    && facts.every(item => factFitsSection(item.value, operation)));

export type ReleasedFact = z.infer<typeof releasedFact>;
export type ClinicalProjection = z.infer<typeof clinicalProjection>;

const routing = z.discriminatedUnion('disposition', [
    z.strictObject({ disposition: z.literal('patient_fact'), section: z.enum(['history', 'findings', 'assessment', 'plan']) }),
    z.strictObject({ disposition: z.enum(['tangent', 'third_party', 'interruption', 'phone_call']) }),
]);
export type DraftRouting = z.infer<typeof routing>;

export const returnProposal = z.strictObject({
    version: z.literal(1), type: proposalType, action: z.enum(['refine', 'finish']),
    draftRevision: z.int().min(0).max(MAX_REFINEMENTS),
    patient: alias, source: alias, revision: alias,
    items: z.array(z.strictObject({ fact: alias, routing,
        reporters: z.array(z.strictObject({ role: reporterRole, alias })).max(MAX_REPORTERS),
    })).max(MAX_FACTS),
});

const evidence = z.array(alias).max(MAX_EVIDENCE);
export const structuredProposal = z.discriminatedUnion('type', [
    z.strictObject({ type: z.literal('therapy'), evidence, atc: drug, dose: quantity.positive(), unit: doseUnit }),
    z.strictObject({ type: z.literal('checkup'), evidence, dayOffset: z.int().min(0).max(365) }),
    z.strictObject({ type: z.literal('diagnosis'), evidence, icd11: diagnosis }),
]);
export type StructuredProposal = z.infer<typeof structuredProposal>;
export const proposalDeposit = returnProposal.extend({
    action: z.literal('finish'), proposals: z.array(structuredProposal).min(1).max(MAX_PROPOSALS),
});

export const visitSegment = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('candidate'), dayOffset: relativeDay, value: fact }),
    z.strictObject({ kind: z.enum(['tangent', 'third_party', 'interruption', 'phone_call']) }),
]);
export type VisitSegment = z.infer<typeof visitSegment>;
export const startArguments = z.strictObject({ operation, segments: z.array(visitSegment).min(1).max(32).optional() })
    .refine(args => (args.operation === 'reviewed_visit') === Boolean(args.segments));
export const readArguments = z.strictObject({ request: alias, delivery: alias });
export const draftArguments = z.strictObject({ request: alias, proposal: returnProposal });
export const proposalArguments = z.strictObject({ request: alias, proposal: proposalDeposit });
export const desktopCommand = z.discriminatedUnion('tool', [
    z.strictObject({ tool: z.literal('start'), args: startArguments }),
    z.strictObject({ tool: z.literal('read'), args: readArguments }),
    z.strictObject({ tool: z.literal('draft'), args: draftArguments }),
    z.strictObject({ tool: z.literal('propose'), args: proposalArguments }),
]);
export type DesktopCommand = z.infer<typeof desktopCommand>;
export const startReceipt = z.strictObject({ request: alias, status: z.literal('awaiting_web_consent') });
export const draftReceipt = z.strictObject({ draftRevision: z.int().min(1).max(MAX_REFINEMENTS + 1),
    status: z.enum(['refined', 'deposited']) });
export const proposalReceipt = z.strictObject({ draftRevision: z.int().min(1).max(MAX_REFINEMENTS + 1),
    status: z.literal('deposited'), items: z.int().min(1).max(MAX_PROPOSALS + 1) });
