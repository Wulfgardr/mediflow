import type { DossierStep, DossierStepMap } from './dossier-step-map';

export const DOSSIER_STEP_ENTRIES_REQUEST_SCHEMA = 'mediflow.dossier.step-entries.request.v1' as const;
export const DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA = 'mediflow.dossier.step-entries.response.v1' as const;

export const DOSSIER_STEP_ENTRIES_MAX_REQUEST_CHARS = 60_000;
export const DOSSIER_STEP_ENTRIES_MAX_ENTRIES = 80;
export const DOSSIER_STEP_ENTRIES_MAX_STEPS_PER_ENTRY = 12;
const MAX_CONCEPT_CHARS = 160;
const MAX_DOSE_CHARS = 80;
const MAX_DATE_CHARS = 32;
const MAX_STEP_REF_CHARS = 160;

export type DossierStepEntryKind = 'diagnosis' | 'therapy' | 'service_prescription' | 'anamnesis';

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
            items: { anyOf: (Object.keys(DOSSIER_STEP_ENTRY_STATUSES) as DossierStepEntryKind[]).map(entryVariant) },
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

const isRecord = (value: unknown): value is Record<string, unknown> =>
    typeof value === 'object' && value !== null && !Array.isArray(value);

const exactKeys = (value: Record<string, unknown>, keys: readonly string[]) => {
    const actual = Object.keys(value).sort();
    return actual.length === keys.length && [...keys].sort().every((key, index) => key === actual[index]);
};

const boundedString = (value: unknown, max: number): value is string => typeof value === 'string' && value.length <= max;

const includes = <T extends string>(values: readonly T[], value: unknown): value is T =>
    typeof value === 'string' && (values as readonly string[]).includes(value);

function readEntry(value: unknown): DossierStepEntry | null {
    if (!isRecord(value) || !exactKeys(value, ['kind', 'concept', 'subject', 'reportedBy', 'status', 'eventDate', 'dose', 'steps'])) return null;
    const { kind, concept, subject, reportedBy, status, eventDate, dose, steps } = value;
    if (!includes(Object.keys(DOSSIER_STEP_ENTRY_STATUSES) as DossierStepEntryKind[], kind)) return null;
    if (!includes(DOSSIER_STEP_ENTRY_STATUSES[kind], status)) return null;
    if (!boundedString(concept, MAX_CONCEPT_CHARS) || !concept.trim()) return null;
    if (!includes(DOSSIER_STEP_ENTRY_SUBJECTS, subject) || !includes(DOSSIER_STEP_ENTRY_INFORMANTS, reportedBy)) return null;
    if (!boundedString(eventDate, MAX_DATE_CHARS) || !boundedString(dose, MAX_DOSE_CHARS)) return null;
    if (!Array.isArray(steps) || steps.length < 1 || steps.length > DOSSIER_STEP_ENTRIES_MAX_STEPS_PER_ENTRY
        || !steps.every((step) => boundedString(step, MAX_STEP_REF_CHARS) && step.trim())) return null;
    return Object.freeze({
        kind, concept: concept.replace(/\s+/gu, ' ').trim(), subject, reportedBy, status,
        eventDate: eventDate.trim(), dose: dose.replace(/\s+/gu, ' ').trim(),
        steps: Object.freeze([...new Set(steps.map((step) => step.trim().replace(/^\[(.+)\]$/u, '$1')))]),
    });
}

export function parseDossierStepEntriesResponse(content: unknown): DossierStepEntriesParseResult {
    let value: unknown = content;
    if (typeof content === 'string') {
        try { value = JSON.parse(content); } catch { return { ok: false, error: 'not_json' }; }
    }
    if (!isRecord(value)) return { ok: false, error: 'not_object' };
    if (!exactKeys(value, ['abstention', 'documentDate', 'entries'])) return { ok: false, error: 'unexpected_fields' };
    if (!includes(DOSSIER_STEP_ENTRIES_ABSTENTIONS, value.abstention)) return { ok: false, error: 'abstention_invalid' };
    if (!boundedString(value.documentDate, MAX_DATE_CHARS)) return { ok: false, error: 'document_date_invalid' };
    if (!Array.isArray(value.entries) || value.entries.length > DOSSIER_STEP_ENTRIES_MAX_ENTRIES) return { ok: false, error: 'entries_invalid' };
    if (value.abstention !== 'none' && value.entries.length) return { ok: false, error: 'abstention_with_entries' };
    const entries: DossierStepEntry[] = [];
    for (const raw of value.entries) {
        const entry = readEntry(raw);
        if (!entry) return { ok: false, error: 'entry_invalid' };
        entries.push(entry);
    }
    return {
        ok: true,
        response: Object.freeze({
            schemaVersion: DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA,
            abstention: value.abstention,
            documentDate: value.documentDate.trim(),
            entries: Object.freeze(entries),
        }),
    };
}
