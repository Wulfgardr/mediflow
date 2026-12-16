import { parseCheckupStatus, parseTherapyStatus } from './status-normalization';

type WriteNormalizationResult<T> =
    | { ok: true; values: T }
    | { ok: false; error: string };

type EntryCreateValues = {
    id: string;
    patientId: string;
    type: string;
    title: string;
    date: Date;
    content: string;
    setting: string | null;
    metadata: string | null;
    attachments: string | null;
    version: number;
    createdAt: Date;
    updatedAt: Date;
};

type EntryUpdateValues = {
    type?: string;
    title?: string;
    date?: Date;
    content?: string;
    setting?: string | null;
    metadata?: string | null;
    attachments?: string | null;
    deletedAt?: Date | null;
    deletionReason?: string | null;
    updatedAt?: Date;
};

type TherapyCreateValues = Record<typeof therapyFields[number], string | null> & {
    id: string;
    patientId: string;
    drugName: string;
    dosage: string;
    status: 'active' | 'unverified' | 'suspended' | 'completed';
    startDate: Date;
    endDate: Date | null;
    version: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    deletionReason: string | null;
};

type TherapyUpdateValues = {
    drugName?: string;
    aic?: string | null;
    atc?: string | null;
    activePrinciple?: string | null;
    dosage?: string;
    motivation?: string | null;
    diagnosisCode?: string | null;
    diagnosisName?: string | null;
    status?: 'active' | 'unverified' | 'suspended' | 'completed';
    startDate?: Date | null;
    endDate?: Date | null;
    updatedAt?: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
};

type CheckupCreateValues = {
    id: string;
    patientId: string;
    date: Date;
    title: string;
    notes: string | null;
    status: 'pending' | 'completed' | 'cancelled';
    source: CheckupSource;
    version: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    deletionReason: string | null;
};

type CheckupUpdateValues = {
    date?: Date;
    title?: string;
    notes?: string | null;
    status?: 'pending' | 'completed' | 'cancelled';
    source?: CheckupSource | null;
    updatedAt?: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
};

export type CheckupSource = 'manual' | 'ai_suggestion';

type ObservationCreateValues = {
    id: string;
    patientId: string;
    codeSystem: 'LOINC';
    code: string;
    display: string;
    unitSystem: 'UCUM';
    unitCode: string;
    value: string;
    notes: string | null;
    refLow: string | null;
    refHigh: string | null;
    refText: string | null;
    servicePrescriptionItemId: string | null;
    observedAt: Date;
    source: CheckupSource;
    version: number;
    createdAt: Date;
    updatedAt: Date;
    deletedAt: Date | null;
    deletionReason: string | null;
};

type ObservationUpdateValues = {
    codeSystem?: 'LOINC';
    code?: string;
    display?: string;
    unitSystem?: 'UCUM';
    unitCode?: string;
    value?: string;
    notes?: string | null;
    refLow?: string | null;
    refHigh?: string | null;
    refText?: string | null;
    servicePrescriptionItemId?: string | null;
    observedAt?: Date;
    source?: CheckupSource | null;
    updatedAt?: Date;
    deletedAt?: Date | null;
    deletionReason?: string | null;
};

function parseFields<T extends Record<string, unknown>>(fields: { [K in keyof T]: () => WriteNormalizationResult<T[K]> }): WriteNormalizationResult<T>;
function parseFields(fields: Record<string, () => WriteNormalizationResult<unknown>>): WriteNormalizationResult<Record<string, unknown>> {
    const values: Record<string, unknown> = {};
    for (const [key, parse] of Object.entries(fields)) {
        const parsed = parse();
        if (!parsed.ok) return parsed;
        values[key] = parsed.values;
    }
    return { ok: true, values };
}

function isNonEmptyString(value: unknown): value is string {
    return typeof value === 'string' && value.trim().length > 0;
}

function parseRequiredString(value: unknown, field: string): WriteNormalizationResult<string> {
    if (!isNonEmptyString(value)) {
        return { ok: false, error: `Invalid ${field}` };
    }

    return { ok: true, values: value };
}

function parseRequiredDate(value: unknown, field: string): WriteNormalizationResult<Date> {
    const parsed = parseDate(value);
    if (!parsed) {
        return { ok: false, error: `Invalid ${field}` };
    }

    return { ok: true, values: parsed };
}

function parseDate(value: unknown): Date | null {
    if (!value) return null;
    if (typeof value !== 'string' && typeof value !== 'number' && !(value instanceof Date)) return null;
    const parsed = value instanceof Date ? value : new Date(value);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function parseString(value: unknown, field: string): WriteNormalizationResult<string> {
    return typeof value === 'string' ? { ok: true, values: value } : { ok: false, error: `Invalid ${field}` };
}

function parseNullableString(value: unknown, field: string): WriteNormalizationResult<string | null> {
    return value == null ? { ok: true, values: null } : parseString(value, field);
}

function parseOptionalString(value: unknown, field: string): WriteNormalizationResult<string | undefined> {
    return value === undefined ? { ok: true, values: undefined } : parseString(value, field);
}

function parseOptionalRequiredString(value: unknown, field: string): WriteNormalizationResult<string | undefined> {
    return value === undefined ? { ok: true, values: undefined } : parseRequiredString(value, field);
}

function parseOptionalNullableString(value: unknown, field: string): WriteNormalizationResult<string | null | undefined> {
    return value === null || value === '' ? { ok: true, values: null } : parseOptionalString(value, field);
}

/* Service prescription item IDs are identifiers, never meaningful blank text. */
function parseNullableTrimmedString(value: unknown, field: string): WriteNormalizationResult<string | null> {
    const parsed = parseNullableString(value, field);
    if (!parsed.ok) return parsed;
    return { ok: true, values: parsed.values?.trim() || null };
}

/* Preserve omission on update while normalizing an explicit blank link to null. */
function parseOptionalNullableTrimmedString(value: unknown, field: string): WriteNormalizationResult<string | null | undefined> {
    const parsed = parseOptionalNullableString(value, field);
    if (!parsed.ok) return parsed;
    return { ok: true, values: parsed.values === undefined ? undefined : parsed.values?.trim() || null };
}

function parseOptionalDate(value: unknown, field: string): WriteNormalizationResult<Date | undefined> {
    return value === undefined ? { ok: true, values: undefined } : parseRequiredDate(value, field);
}

function parseOptionalNullableDate(value: unknown, field: string): WriteNormalizationResult<Date | null | undefined> {
    return value === null || value === '' ? { ok: true, values: null } : parseOptionalDate(value, field);
}

function normalizeJsonText(value: unknown, field: string): WriteNormalizationResult<string | null> {
    if (value == null) {
        return { ok: true, values: null };
    }

    if (typeof value === 'string') {
        return { ok: true, values: value };
    }

    try {
        return { ok: true, values: JSON.stringify(value) };
    } catch {
        return { ok: false, error: `Invalid ${field}` };
    }
}

function normalizeOptionalJsonText(value: unknown, field: string): WriteNormalizationResult<string | null | undefined> {
    if (value === undefined) {
        return { ok: true, values: undefined };
    }

    return normalizeJsonText(value, field);
}

function normalizeEntrySetting(value: unknown): WriteNormalizationResult<string | null> {
    if (value == null || value === '') {
        return { ok: true, values: null };
    }

    if (value === 'home' || value === 'hospital' || value === 'ambulatory') {
        return { ok: true, values: value };
    }

    return { ok: false, error: 'Invalid setting' };
}

function normalizeOptionalEntrySetting(value: unknown): WriteNormalizationResult<string | null | undefined> {
    if (value === undefined) {
        return { ok: true, values: undefined };
    }

    return normalizeEntrySetting(value);
}

export function normalizeCheckupSource(value: unknown): WriteNormalizationResult<CheckupSource> {
    if (value == null || value === '') {
        return { ok: true, values: 'manual' };
    }

    if (value === 'manual' || value === 'ai_suggestion') {
        return { ok: true, values: value };
    }

    return { ok: false, error: 'Invalid source' };
}

export function normalizeOptionalCheckupSource(value: unknown): WriteNormalizationResult<CheckupSource | null | undefined> {
    if (value === undefined) {
        return { ok: true, values: undefined };
    }

    if (value === null || value === '') {
        return { ok: true, values: null };
    }

    return normalizeCheckupSource(value);
}

function normalizeObservationValue(value: unknown, allowClear = false): WriteNormalizationResult<string> {
    if (typeof value === 'number' && Number.isFinite(value)) {
        return { ok: true, values: String(value) };
    }
    if (typeof value === 'string' && value.trim().length > 0) {
        return { ok: true, values: value.trim() };
    }
    if (allowClear && (value === null || value === '')) {
        return { ok: true, values: '' };
    }

    return { ok: false, error: 'Invalid value field' };
}

function normalizeObservationCodeSystem(value: unknown): WriteNormalizationResult<'LOINC'> {
    const codeSystem = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (codeSystem !== 'LOINC') {
        return { ok: false, error: 'Only LOINC observations are supported' };
    }

    return { ok: true, values: 'LOINC' };
}

function normalizeObservationUnitSystem(value: unknown): WriteNormalizationResult<'UCUM'> {
    const unitSystem = typeof value === 'string' ? value.trim().toUpperCase() : '';
    if (unitSystem !== 'UCUM') {
        return { ok: false, error: 'Only UCUM units are supported' };
    }

    return { ok: true, values: 'UCUM' };
}

export function normalizeEntryCreateInput(
    input: Record<string, unknown>,
    context: { id: string; patientId: string; now?: Date }
): WriteNormalizationResult<EntryCreateValues> {
    const parsed = parseFields({
        type: () => parseRequiredString(input.type, 'type'),
        date: () => parseRequiredDate(input.date, 'date'),
        content: () => parseRequiredString(input.content, 'content'),
        title: () => parseOptionalString(input.title, 'title'),
        setting: () => normalizeEntrySetting(input.setting),
        metadata: () => normalizeJsonText(input.metadata, 'metadata'),
        attachments: () => normalizeJsonText(input.attachments, 'attachments'),
        updatedAt: () => parseOptionalDate(input.updatedAt, 'updatedAt'),
    });
    if (!parsed.ok) return parsed;

    const { type, title, date, content, setting, metadata, attachments, updatedAt } = parsed.values;
    const now = context.now ?? new Date();

    return {
        ok: true,
        values: {
            id: context.id,
            patientId: context.patientId,
            type, title: title ?? 'Voce clinica',
            date, content, setting, metadata, attachments,
            version: 1, createdAt: now,
            updatedAt: updatedAt ?? now,
        },
    };
}

export function normalizeEntryUpdateInput(
    input: Record<string, unknown>
): WriteNormalizationResult<EntryUpdateValues> {
    const parsed = parseFields({
        nextDate: () => parseOptionalDate(input.date, 'date'),
        nextDeletedAt: () => parseOptionalNullableDate(input.deletedAt, 'deletedAt'),
        nextUpdatedAt: () => parseOptionalDate(input.updatedAt, 'updatedAt'),
        nextTitle: () => parseOptionalString(input.title, 'title'),
        nextSetting: () => normalizeOptionalEntrySetting(input.setting),
        nextMetadata: () => normalizeOptionalJsonText(input.metadata, 'metadata'),
        nextAttachments: () => normalizeOptionalJsonText(input.attachments, 'attachments'),
        nextDeletionReason: () => parseNullableString(input.deletionReason, 'deletionReason'),
    });
    if (!parsed.ok) return parsed;

    const nextType = typeof input.type === 'string' ? input.type : undefined;
    const nextContent = typeof input.content === 'string' ? input.content : undefined;
    const hasDeletionReason = Object.prototype.hasOwnProperty.call(input, 'deletionReason');

    if (!hasDeletionReason && [nextType, nextContent, parsed.values.nextDate, parsed.values.nextTitle, parsed.values.nextSetting,
        parsed.values.nextMetadata, parsed.values.nextAttachments, parsed.values.nextDeletedAt, parsed.values.nextUpdatedAt].every(value => value === undefined)) {
        return { ok: false, error: 'No valid fields to update' };
    }

    return {
        ok: true,
        values: {
            type: nextType,
            title: parsed.values.nextTitle,
            content: nextContent,
            date: parsed.values.nextDate,
            setting: parsed.values.nextSetting,
            metadata: parsed.values.nextMetadata,
            attachments: parsed.values.nextAttachments,
            deletedAt: parsed.values.nextDeletedAt,
            deletionReason: hasDeletionReason ? parsed.values.nextDeletionReason : undefined,
            updatedAt: parsed.values.nextUpdatedAt ?? new Date(),
        },
    };
}

const therapyFields = ['aic', 'atc', 'activePrinciple', 'motivation', 'diagnosisCode', 'diagnosisName'] as const;
function therapyDetails<T>(input: Record<string, unknown>, empty: T, parse: (value: unknown, key: string) => WriteNormalizationResult<T>) {
    const values: Record<typeof therapyFields[number], T> = {
        aic: empty, atc: empty, activePrinciple: empty, motivation: empty, diagnosisCode: empty, diagnosisName: empty,
    };
    for (const key of therapyFields) {
        const parsed = parse(input[key], key);
        if (!parsed.ok) return parsed;
        values[key] = parsed.values;
    }
    return { ok: true, values } as const;
}

export function normalizeTherapyCreateInput(
    input: Record<string, unknown>,
    context: { id: string; patientId: string; now?: Date }
): WriteNormalizationResult<TherapyCreateValues> {
    const now = context.now ?? new Date();
    const parsed = parseFields({
        drugName: () => parseRequiredString(input.drugName, 'drugName'),
        dosage: () => parseRequiredString(input.dosage, 'dosage'),
        startDate: () => parseRequiredDate(input.startDate, 'startDate'),
        details: () => therapyDetails(input, null, parseNullableString),
    });
    if (!parsed.ok) return parsed;

    const normalizedStatus = input.status === undefined ? 'active' : parseTherapyStatus(input.status);
    if (!normalizedStatus) {
        return { ok: false, error: 'Invalid therapy status' };
    }

    const hasEndDate = Object.prototype.hasOwnProperty.call(input, 'endDate');
    const nextEndDate = parseDate(input.endDate);
    if (hasEndDate && input.endDate !== null && input.endDate !== '' && nextEndDate === null) {
        return { ok: false, error: 'Invalid endDate' };
    }

    return {
        ok: true,
        values: {
            id: context.id,
            patientId: context.patientId,
            drugName: parsed.values.drugName,
            ...parsed.values.details,
            dosage: parsed.values.dosage,
            status: normalizedStatus,
            startDate: parsed.values.startDate,
            endDate: nextEndDate,
            version: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            deletionReason: null,
        },
    };
}

export function normalizeTherapyUpdateInput(
    input: Record<string, unknown>
): WriteNormalizationResult<TherapyUpdateValues> {
    const parsed = parseFields({
        drugName: () => parseOptionalRequiredString(input.drugName, 'drugName'),
        dosage: () => parseOptionalRequiredString(input.dosage, 'dosage'),
        startDate: (): WriteNormalizationResult<Date | null | undefined> => input.status === 'unverified' && input.startDate === null ? { ok: true as const, values: null } : parseOptionalDate(input.startDate, 'startDate'),
        endDate: () => parseOptionalNullableDate(input.endDate, 'endDate'),
        updatedAt: () => parseOptionalDate(input.updatedAt, 'updatedAt'),
        deletedAt: () => parseOptionalNullableDate(input.deletedAt, 'deletedAt'),
        deletionReason: () => parseOptionalNullableString(input.deletionReason, 'deletionReason'),
        details: () => therapyDetails(input, undefined, parseOptionalNullableString),
    });
    if (!parsed.ok) return parsed;

    const hasStatus = Object.prototype.hasOwnProperty.call(input, 'status');
    const hasDeletionReason = Object.prototype.hasOwnProperty.call(input, 'deletionReason');
    let status: TherapyUpdateValues['status'];
    if (hasStatus) {
        const parsedStatus = parseTherapyStatus(input.status);
        if (!parsedStatus) {
            return { ok: false, error: 'Invalid therapy status' };
        }
        status = parsedStatus;
    }

    if (!hasDeletionReason && [parsed.values.drugName, ...Object.values(parsed.values.details), parsed.values.dosage,
        status, parsed.values.startDate,
        parsed.values.endDate, parsed.values.updatedAt, parsed.values.deletedAt].every(value => value === undefined)) {
        return { ok: false, error: 'No valid fields to update' };
    }

    return {
        ok: true,
        values: {
            drugName: parsed.values.drugName,
            ...parsed.values.details,
            dosage: parsed.values.dosage,
            status,
            startDate: parsed.values.startDate,
            endDate: parsed.values.endDate,
            updatedAt: parsed.values.updatedAt ?? new Date(),
            deletedAt: parsed.values.deletedAt,
            deletionReason: hasDeletionReason ? parsed.values.deletionReason : undefined,
        },
    };
}

export function normalizeCheckupCreateInput(
    input: Record<string, unknown>,
    context: { id: string; patientId: string; now?: Date }
): WriteNormalizationResult<CheckupCreateValues> {
    const now = context.now ?? new Date();
    const parsed = parseFields({
        date: () => parseRequiredDate(input.date, 'date'),
        title: () => parseRequiredString(input.title, 'title'),
        notes: () => parseNullableString(input.notes, 'notes'),
    });
    if (!parsed.ok) return parsed;

    const normalizedStatus = input.status === undefined ? 'pending' : parseCheckupStatus(input.status);
    if (!normalizedStatus) {
        return { ok: false, error: 'Invalid checkup status' };
    }

    const source = normalizeCheckupSource(input.source);
    if (!source.ok) return source;

    return {
        ok: true,
        values: {
            id: context.id,
            patientId: context.patientId,
            ...parsed.values,
            status: normalizedStatus,
            source: source.values,
            version: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            deletionReason: null,
        },
    };
}

export function normalizeCheckupUpdateInput(
    input: Record<string, unknown>
): WriteNormalizationResult<CheckupUpdateValues> {
    const parsed = parseFields({
        date: () => parseOptionalDate(input.date, 'date'),
        title: () => parseOptionalRequiredString(input.title, 'title'),
        notes: () => parseOptionalNullableString(input.notes, 'notes'),
        updatedAt: () => parseOptionalDate(input.updatedAt, 'updatedAt'),
        deletedAt: () => parseOptionalNullableDate(input.deletedAt, 'deletedAt'),
        deletionReason: () => parseOptionalNullableString(input.deletionReason, 'deletionReason'),
    });
    if (!parsed.ok) return parsed;

    const hasStatus = Object.prototype.hasOwnProperty.call(input, 'status');
    let status: CheckupUpdateValues['status'];
    if (hasStatus) {
        const parsedStatus = parseCheckupStatus(input.status);
        if (!parsedStatus) {
            return { ok: false, error: 'Invalid checkup status' };
        }
        status = parsedStatus;
    }

    const source = normalizeOptionalCheckupSource(input.source);
    if (!source.ok) return source;
    const hasDeletionReason = Object.prototype.hasOwnProperty.call(input, 'deletionReason');

    if (!hasDeletionReason && [parsed.values.date, parsed.values.title, parsed.values.notes, status, source.values,
        parsed.values.updatedAt, parsed.values.deletedAt].every(value => value === undefined)) {
        return { ok: false, error: 'No valid fields to update' };
    }

    return {
        ok: true,
        values: {
            date: parsed.values.date,
            title: parsed.values.title,
            notes: parsed.values.notes,
            status,
            source: source.values,
            updatedAt: parsed.values.updatedAt ?? new Date(),
            deletedAt: parsed.values.deletedAt,
            deletionReason: hasDeletionReason ? parsed.values.deletionReason : undefined,
        },
    };
}

export function normalizeObservationCreateInput(
    input: Record<string, unknown>,
    context: { id: string; patientId: string; now?: Date; allowServicePrescriptionItemLink?: boolean }
): WriteNormalizationResult<ObservationCreateValues> {
    const now = context.now ?? new Date();
    const parsed = parseFields({
        codeSystem: () => normalizeObservationCodeSystem(input.codeSystem),
        code: () => parseRequiredString(input.code, 'code'),
        display: () => parseRequiredString(input.display, 'display'),
        unitSystem: () => normalizeObservationUnitSystem(input.unitSystem),
        unitCode: () => parseRequiredString(input.unitCode, 'unitCode'),
        value: () => normalizeObservationValue(input.value),
        notes: () => parseNullableString(input.notes, 'notes'),
        refLow: () => parseNullableString(input.refLow, 'refLow'),
        refHigh: () => parseNullableString(input.refHigh, 'refHigh'),
        refText: () => parseNullableString(input.refText, 'refText'),
    });
    if (!parsed.ok) return parsed;

    const servicePrescriptionItemId = context.allowServicePrescriptionItemLink
        ? parseNullableTrimmedString(input.servicePrescriptionItemId, 'servicePrescriptionItemId')
        : { ok: true as const, values: null };
    if (!servicePrescriptionItemId.ok) return servicePrescriptionItemId;

    const observedAt = parseRequiredDate(input.observedAt, 'observedAt');
    if (!observedAt.ok) return observedAt;

    const source = normalizeCheckupSource(input.source);
    if (!source.ok) return source;

    return {
        ok: true,
        values: {
            id: context.id,
            patientId: context.patientId,
            ...parsed.values,
            code: parsed.values.code.trim(),
            display: parsed.values.display.trim(),
            unitCode: parsed.values.unitCode.trim(),
            servicePrescriptionItemId: servicePrescriptionItemId.values,
            observedAt: observedAt.values,
            source: source.values,
            version: 1,
            createdAt: now,
            updatedAt: now,
            deletedAt: null,
            deletionReason: null,
        },
    };
}

export function normalizeObservationUpdateInput(
    input: Record<string, unknown>,
    options: { allowServicePrescriptionItemLink?: boolean } = {},
): WriteNormalizationResult<ObservationUpdateValues> {
    const update: ObservationUpdateValues = {};

    if (Object.prototype.hasOwnProperty.call(input, 'codeSystem')) {
        const codeSystem = normalizeObservationCodeSystem(input.codeSystem);
        if (!codeSystem.ok) return codeSystem;
        update.codeSystem = codeSystem.values;
    }

    const code = parseOptionalRequiredString(input.code, 'code');
    if (!code.ok) return code;
    if (code.values !== undefined) update.code = code.values.trim();

    const display = parseOptionalRequiredString(input.display, 'display');
    if (!display.ok) return display;
    if (display.values !== undefined) update.display = display.values.trim();

    if (Object.prototype.hasOwnProperty.call(input, 'unitSystem')) {
        const unitSystem = normalizeObservationUnitSystem(input.unitSystem);
        if (!unitSystem.ok) return unitSystem;
        update.unitSystem = unitSystem.values;
    }

    const unitCode = parseOptionalRequiredString(input.unitCode, 'unitCode');
    if (!unitCode.ok) return unitCode;
    if (unitCode.values !== undefined) update.unitCode = unitCode.values.trim();

    if (Object.prototype.hasOwnProperty.call(input, 'value')) {
        const value = normalizeObservationValue(input.value);
        if (!value.ok) return value;
        update.value = value.values;
    }

    const notes = parseOptionalNullableString(input.notes, 'notes');
    if (!notes.ok) return notes;
    if (notes.values !== undefined) update.notes = notes.values;

    const refLow = parseOptionalNullableString(input.refLow, 'refLow');
    if (!refLow.ok) return refLow;
    if (refLow.values !== undefined) update.refLow = refLow.values;

    const refHigh = parseOptionalNullableString(input.refHigh, 'refHigh');
    if (!refHigh.ok) return refHigh;
    if (refHigh.values !== undefined) update.refHigh = refHigh.values;

    const refText = parseOptionalNullableString(input.refText, 'refText');
    if (!refText.ok) return refText;
    if (refText.values !== undefined) update.refText = refText.values;

    if (options.allowServicePrescriptionItemLink) {
        const servicePrescriptionItemId = parseOptionalNullableTrimmedString(input.servicePrescriptionItemId, 'servicePrescriptionItemId');
        if (!servicePrescriptionItemId.ok) return servicePrescriptionItemId;
        if (servicePrescriptionItemId.values !== undefined) update.servicePrescriptionItemId = servicePrescriptionItemId.values;
    }

    const observedAt = parseOptionalDate(input.observedAt, 'observedAt');
    if (!observedAt.ok) return observedAt;
    if (observedAt.values !== undefined) update.observedAt = observedAt.values;

    const source = normalizeOptionalCheckupSource(input.source);
    if (!source.ok) return source;
    if (source.values !== undefined) update.source = source.values;

    const parsed = parseFields({
        updatedAt: () => parseOptionalDate(input.updatedAt, 'updatedAt'),
        deletedAt: () => parseOptionalNullableDate(input.deletedAt, 'deletedAt'),
        deletionReason: () => parseOptionalNullableString(input.deletionReason, 'deletionReason'),
    });
    if (!parsed.ok) return parsed;

    const hasDeletionReason = Object.prototype.hasOwnProperty.call(input, 'deletionReason');

    if (parsed.values.updatedAt !== undefined) update.updatedAt = parsed.values.updatedAt;
    if (parsed.values.deletedAt !== undefined) update.deletedAt = parsed.values.deletedAt;
    if (hasDeletionReason) update.deletionReason = parsed.values.deletionReason;

    if (Object.keys(update).length === 0) {
        return { ok: false, error: 'No valid fields to update' };
    }

    return {
        ok: true,
        values: {
            ...update,
            updatedAt: update.updatedAt ?? new Date(),
        },
    };
}
