import type { DossierStep, DossierStepMap } from './dossier-step-map';
import { z } from 'zod';
import { closedObjectParser, parseJsonContent } from '../../closed-object-schema';

export const DOSSIER_STEP_ENTRIES_REQUEST_SCHEMA = 'mediflow.dossier.step-entries.request.v1' as const;
export const DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA = 'mediflow.dossier.step-entries.response.v1' as const;

export const DOSSIER_STEP_ENTRIES_MAX_REQUEST_CHARS = 60_000;
export const DOSSIER_STEP_ENTRIES_MAX_ENTRIES = 80;
export const DOSSIER_STEP_ENTRIES_MAX_STEPS_PER_ENTRY = 12;
const MAX_CONCEPT_CHARS = 160;
const MAX_DOSE_CHARS = 80;
const MAX_DATE_CHARS = 32;
const MAX_STEP_REF_CHARS = 160;

export const DOSSIER_STEP_ENTRY_KINDS = Object.freeze(['diagnosis', 'anamnesis', 'therapy', 'service_prescription'] as const);
export type DossierStepEntryKind = (typeof DOSSIER_STEP_ENTRY_KINDS)[number];

export const DOSSIER_STEP_ENTRY_STATUSES = Object.freeze({
    diagnosis: ['present', 'negated', 'hypothetical', 'past', 'undecided_by_source'],
    anamnesis: ['present', 'negated', 'hypothetical', 'past', 'undecided_by_source'],
    therapy: ['present', 'negated', 'suspended', 'decided', 'to_evaluate', 'hypothetical', 'past', 'cancelled', 'undecided_by_source'],
    service_prescription: ['performed', 'decided', 'to_evaluate', 'hypothetical', 'cancelled', 'negated', 'undecided_by_source'],
} as const satisfies Record<DossierStepEntryKind, readonly string[]>);

export type DossierStepEntryStatus = (typeof DOSSIER_STEP_ENTRY_STATUSES)[DossierStepEntryKind][number];

export const DOSSIER_STEP_ENTRY_RELATIVES = Object.freeze([
    'mother', 'father', 'spouse', 'son', 'daughter', 'brother', 'sister', 'other_relative', 'companion',
] as const);
export type DossierStepEntryRelative = (typeof DOSSIER_STEP_ENTRY_RELATIVES)[number];
export type DossierStepEntrySubject = 'patient' | DossierStepEntryRelative;
export type DossierStepEntryInformant = DossierStepEntrySubject | 'physician' | 'unspecified';

export const DOSSIER_STEP_ENTRY_SUBJECTS: readonly DossierStepEntrySubject[] = Object.freeze(['patient', ...DOSSIER_STEP_ENTRY_RELATIVES]);
export const DOSSIER_STEP_ENTRY_INFORMANTS: readonly DossierStepEntryInformant[] = Object.freeze(
    ['physician', 'patient', ...DOSSIER_STEP_ENTRY_RELATIVES, 'unspecified']);

export const DOSSIER_STEP_ENTRIES_ABSTENTIONS = Object.freeze(['none', 'no_clinical_facts', 'unreadable', 'multiple_patients'] as const);
export type DossierStepEntriesAbstention = (typeof DOSSIER_STEP_ENTRIES_ABSTENTIONS)[number];

export type DossierStepEntriesRequestStep = Readonly<{ ref: string; text: string }>;

export type DossierStepEntriesRequest = Readonly<{
    schemaVersion: typeof DOSSIER_STEP_ENTRIES_REQUEST_SCHEMA;
    sourceSha256: string;
    documentType: string | null;
    documentDate: string | null;
    steps: readonly DossierStepEntriesRequestStep[];
}>;

export type DossierStepEntry = Readonly<{
    kind: DossierStepEntryKind;
    concept: string;
    subject: DossierStepEntrySubject;
    reportedBy: DossierStepEntryInformant;
    status: DossierStepEntryStatus;
    eventDate: string;
    dose: string;
    steps: readonly string[];
}>;

export type DossierStepEntriesResponse = Readonly<{
    schemaVersion: typeof DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA;
    abstention: DossierStepEntriesAbstention;
    documentDate: string;
    entries: readonly DossierStepEntry[];
}>;

export type DossierStepEntriesRequestOutcome =
    | Readonly<{ kind: 'request'; request: DossierStepEntriesRequest }>
    | Readonly<{ kind: 'abstained'; reason: 'map_unavailable' | 'no_steps' | 'too_large' }>;

const ISO_DAY = /^(\d{4})-(\d{2})-(\d{2})$/u;

export function isCalendarDay(value: string): boolean {
    const match = ISO_DAY.exec(value);
    if (!match) return false;
    const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
    const date = new Date(Date.UTC(year, month - 1, day));
    return date.getUTCFullYear() === year && date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}

export function normalizeStepEntryDate(value: string): string | null {
    const trimmed = value.trim();
    if (!trimmed) return '';
    const italian = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/u.exec(trimmed);
    const iso = italian ? `${italian[3]}-${italian[2].padStart(2, '0')}-${italian[1].padStart(2, '0')}` : trimmed;
    return isCalendarDay(iso) ? iso : null;
}

const STEP_ID = /^v1:([a-f0-9]{64}):(\d+):(\d+)(?::ocr:[a-f0-9]{64})?$/u;
const STEP_REF = /^(\d+)\.(\d+)$/u;

export type DossierStepLocation = Readonly<{ sourceSha256: string | null; page: number; ordinal: number }>;

export function parseStepReference(value: string): DossierStepLocation | null {
    const full = STEP_ID.exec(value);
    if (full) return { sourceSha256: full[1], page: Number(full[2]), ordinal: Number(full[3]) };
    const short = STEP_REF.exec(value);
    return short ? { sourceSha256: null, page: Number(short[1]), ordinal: Number(short[2]) } : null;
}

export function dossierStepReference(step: Pick<DossierStep, 'id'>): string {
    const location = parseStepReference(step.id);
    if (!location) throw new Error('Identificatore di passo non valido.');
    return `${location.page}.${location.ordinal}`;
}

export function dossierMapSteps(map: DossierStepMap): readonly DossierStep[] {
    if (map.kind === 'paged') return map.pages.flatMap((page) => page.steps);
    if (map.kind === 'unpaginated') return map.steps;
    return [];
}

export function buildDossierStepEntriesRequest(map: DossierStepMap, context: Readonly<{
    documentType?: string | null;
    verifiedDocumentDate?: string | null;
}> = {}): DossierStepEntriesRequestOutcome {
    if (map.kind === 'unavailable') return { kind: 'abstained', reason: 'map_unavailable' };
    const steps = dossierMapSteps(map).map((step) => ({ ref: dossierStepReference(step), text: step.text.replace(/\s+/gu, ' ').trim() }))
        .filter((step) => step.text);
    if (!steps.length) return { kind: 'abstained', reason: 'no_steps' };
    if (steps.reduce((total, step) => total + step.text.length + step.ref.length + 4, 0) > DOSSIER_STEP_ENTRIES_MAX_REQUEST_CHARS) {
        return { kind: 'abstained', reason: 'too_large' };
    }
    const date = context.verifiedDocumentDate && isCalendarDay(context.verifiedDocumentDate) ? context.verifiedDocumentDate : null;
    const documentType = context.documentType?.replace(/\s+/gu, ' ').trim().slice(0, 120) || null;
    return {
        kind: 'request',
        request: Object.freeze({
            schemaVersion: DOSSIER_STEP_ENTRIES_REQUEST_SCHEMA,
            sourceSha256: map.sourceSha256,
            documentType,
            documentDate: date,
            steps: Object.freeze(steps.map((step) => Object.freeze(step))),
        }),
    };
}

const stringField = Object.freeze({ type: 'string' });

function entryVariant(kind: DossierStepEntryKind) {
    return Object.freeze({
        type: 'object',
        properties: {
            kind: { type: 'string', enum: [kind] },
            concept: stringField,
            subject: { type: 'string', enum: [...DOSSIER_STEP_ENTRY_SUBJECTS] },
            reportedBy: { type: 'string', enum: [...DOSSIER_STEP_ENTRY_INFORMANTS] },
            status: { type: 'string', enum: [...DOSSIER_STEP_ENTRY_STATUSES[kind]] },
            eventDate: stringField,
            dose: stringField,
            steps: { type: 'array', items: stringField, minItems: 1, maxItems: DOSSIER_STEP_ENTRIES_MAX_STEPS_PER_ENTRY },
        },
        required: ['kind', 'concept', 'subject', 'reportedBy', 'status', 'eventDate', 'dose', 'steps'],
        additionalProperties: false,
    });
}

export const DOSSIER_STEP_ENTRIES_JSON_SCHEMA = Object.freeze({
    type: 'object',
    properties: {
        abstention: { type: 'string', enum: [...DOSSIER_STEP_ENTRIES_ABSTENTIONS] },
        documentDate: stringField,
        entries: {
            type: 'array',
            items: { anyOf: DOSSIER_STEP_ENTRY_KINDS.map(entryVariant) },
        },
    },
    required: ['abstention', 'documentDate', 'entries'],
    additionalProperties: false,
});

export type DossierStepEntriesParseError =
    | 'not_json' | 'not_object' | 'unexpected_fields' | 'abstention_invalid' | 'document_date_invalid'
    | 'entries_invalid' | 'entry_invalid' | 'abstention_with_entries';

export type DossierStepEntriesParseResult =
    | Readonly<{ ok: true; response: DossierStepEntriesResponse }>
    | Readonly<{ ok: false; error: DossierStepEntriesParseError }>;

const normalizedText = (max: number) => z.string().max(max).refine(value => value.trim() !== '');

const entries = z.array(z.strictObject({
    kind: z.enum(DOSSIER_STEP_ENTRY_KINDS),
    concept: normalizedText(MAX_CONCEPT_CHARS).transform(concept => concept.replace(/\s+/gu, ' ').trim()),
    subject: z.enum(DOSSIER_STEP_ENTRY_SUBJECTS),
    reportedBy: z.enum(DOSSIER_STEP_ENTRY_INFORMANTS),
    status: z.enum(Object.values(DOSSIER_STEP_ENTRY_STATUSES).flat()),
    eventDate: z.string().max(MAX_DATE_CHARS).transform(date => date.trim()),
    dose: z.string().max(MAX_DOSE_CHARS).transform(dose => dose.replace(/\s+/gu, ' ').trim()),
    steps: z.array(normalizedText(MAX_STEP_REF_CHARS)).min(1).max(DOSSIER_STEP_ENTRIES_MAX_STEPS_PER_ENTRY)
        .transform(steps => Object.freeze([...new Set(steps.map(step => step.trim().replace(/^\[(.+)\]$/u, '$1')))])),
}).refine(entry => DOSSIER_STEP_ENTRY_STATUSES[entry.kind].some(status => status === entry.status))
    .transform(entry => Object.freeze(entry)));

const parseResponseFields = closedObjectParser({
    abstention: z.enum(DOSSIER_STEP_ENTRIES_ABSTENTIONS),
    documentDate: z.string().max(MAX_DATE_CHARS),
    entries: z.array(z.unknown()).max(DOSSIER_STEP_ENTRIES_MAX_ENTRIES),
}, { abstention: 'abstention_invalid', documentDate: 'document_date_invalid', entries: 'entries_invalid' });

export function parseDossierStepEntriesResponse(content: unknown): DossierStepEntriesParseResult {
    const json = parseJsonContent(content);
    if (!json.ok) return { ok: false, error: json.error };
    const fields = parseResponseFields(json.value);
    if (!fields.ok) return fields;
    const { abstention, documentDate } = fields.data;
    if (abstention !== 'none' && fields.data.entries.length) return { ok: false, error: 'abstention_with_entries' };
    const parsed = entries.safeParse(fields.data.entries);
    if (!parsed.success) return { ok: false, error: 'entry_invalid' };
    return {
        ok: true,
        response: Object.freeze({
            schemaVersion: DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA,
            abstention,
            documentDate: documentDate.trim(),
            entries: Object.freeze(parsed.data),
        }),
    };
}
