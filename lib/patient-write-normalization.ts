import { isSealedPatientAllergies } from './patient-allergies';
import { formatPatientNamePart, birthError, identifierError, inferLegacyIdentifierType, normalizeIdentifierValue, type PatientIdentifierType, type BirthDatePrecision } from './patient-identity';
import { patients } from '@/lib/schema';
import { normalizePrimaryAmbulatoryIdInput } from './patient-ambulatory-membership';

type PatientInsertValues = typeof patients.$inferInsert;
type PatientUpdateValues = Partial<PatientInsertValues>;

type ValueResult<T> =
    | { ok: true; value: T }
    | { ok: false; error: string };

type PatientWriteResult<T> =
    | { ok: true; values: T }
    | { ok: false; error: string };

type NormalizePatientCreateOptions = {
    id: string | (() => string);
    ambulatoryId?: string | null;
    allowArchivedOnCreate?: boolean;
    now?: Date;
};

type NormalizePatientUpdateOptions = {
    expectedVersion: number;
    now?: Date;
};

function normalizeStructuredPatientField(
    value: unknown,
    { allowUndefined }: { allowUndefined: boolean }
): string | null | undefined {
    if (value === undefined) {
        return allowUndefined ? undefined : null;
    }
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return JSON.stringify(value);
    return null;
}

function normalizeBirthDateForCreate(value: unknown): ValueResult<Date | null> {
    if (value === undefined || value === null || value === '') {
        return { ok: true, value: null };
    }

    const parsed = new Date(value as string | number | Date);
    if (Number.isNaN(parsed.getTime())) {
        return { ok: false, error: 'Invalid birthDate' };
    }

    return { ok: true, value: parsed };
}

function normalizeBirthDateForUpdate(value: unknown): ValueResult<Date | null | undefined> {
    if (value === undefined) {
        return { ok: true, value: undefined };
    }
    if (value === null || value === '') {
        return { ok: true, value: null };
    }

    const parsed = new Date(value as string | number | Date);
    if (Number.isNaN(parsed.getTime())) {
        return { ok: false, error: 'Invalid birthDate' };
    }

    return { ok: true, value: parsed };
}

// Nullable string columns (per PatientMutationRequest in the OpenAPI contract): a
// string sets the value, an explicit `null` clears it, anything else is a no-op.
function normalizeNullableStringField(value: unknown): string | null | undefined {
    if (typeof value === 'string') return value;
    if (value === null) return null;
    return undefined;
}

// Timestamp opzionale (es. aiSummaryGeneratedAt): stringa ISO/numero/Date -> Date,
// null azzera, undefined e no-op. Un valore non valido viene ignorato (no-op)
// perche e metadato derivato, non un campo critico che deve far fallire la PUT.
function normalizeOptionalTimestampField(value: unknown): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const parsed = new Date(value as string | number | Date);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

function hasPatientUpdatableField(values: PatientUpdateValues): boolean {
    return Object.entries(values).some(
        ([key, value]) => key !== 'updatedAt' && key !== 'version' && value !== undefined
    );
}

export function normalizePatientCreateInput(
    body: Record<string, unknown>,
    options: NormalizePatientCreateOptions
): PatientWriteResult<PatientInsertValues> {
    if (Object.prototype.hasOwnProperty.call(body, 'id') &&
        (typeof body.id !== 'string' || !body.id.trim())) {
        return { ok: false, error: 'Invalid id' };
    }
    const id = typeof body.id === 'string' ? body.id
        : typeof options.id === 'function' ? options.id() : options.id;
    if (!isSealedPatientAllergies(body.allergies)) return { ok: false, error: 'Le allergie devono essere cifrate.' };
    const birthDate = normalizeBirthDateForCreate(body.birthDate);
    if (!birthDate.ok) {
        return birthDate;
    }

    const declaredIdentifier = body.identifierType !== undefined;
    if (!declaredIdentifier && typeof body.taxCode !== 'string') return { ok: false, error: 'Missing required fields' };
    const identifierType = declaredIdentifier ? body.identifierType as PatientIdentifierType : inferLegacyIdentifierType(body.taxCode as string);
    const identityError = declaredIdentifier ? identifierError(identifierType, body.taxCode) : null;
    if (identityError) return { ok: false, error: identityError };
    const birthDatePrecision = (body.birthDatePrecision ?? (birthDate.value ? 'exact' : body.birthYear != null ? 'estimated' : 'unknown')) as BirthDatePrecision;
    const birthYear = body.birthYear == null ? null : body.birthYear as number;
    const birth = birthError({ identifierType, birthDate: birthDate.value, birthDatePrecision, birthYear });
    if (birth) return { ok: false, error: birth };
    if (typeof body.firstName !== 'string' || !body.firstName.trim() || typeof body.lastName !== 'string' || !body.lastName.trim()) return { ok: false, error: 'Inserisci nome e cognome del paziente.' };
    const now = options.now ?? new Date();

    return {
        ok: true,
        values: {
            id,
            firstName: formatPatientNamePart(body.firstName),
            lastName: formatPatientNamePart(body.lastName),
            taxCode: declaredIdentifier ? identifierType === 'none' ? '' : normalizeIdentifierValue(identifierType, body.taxCode as string) : body.taxCode as string,
            identifierType, birthDatePrecision, birthYear,
            birthDate: birthDate.value,
            address: typeof body.address === 'string' ? body.address : null,
            phone: typeof body.phone === 'string' ? body.phone : null,
            caregiver: typeof body.caregiver === 'string' ? body.caregiver : null,
            exemptions: normalizeStructuredPatientField(body.exemptions, { allowUndefined: false }),
            diagnoses: normalizeStructuredPatientField(body.diagnoses, { allowUndefined: false }),
            allergies: body.allergies ?? null,
            monitoringProfile: typeof body.monitoringProfile === 'string' ? body.monitoringProfile : null,
            statusReason: typeof body.statusReason === 'string' ? body.statusReason : null,
            notes: typeof body.notes === 'string' && body.notes.length > 0 ? body.notes : null,
            isAdi: typeof body.isAdi === 'boolean' ? body.isAdi : false,
            isArchived: options.allowArchivedOnCreate && typeof body.isArchived === 'boolean'
                ? body.isArchived
                : false,
            version: 1,
            ambulatoryId: options.ambulatoryId ?? null,
            createdAt: now,
            updatedAt: now,
        },
    };
}

export function normalizePatientUpdateInput(
    body: Record<string, unknown>,
    options: NormalizePatientUpdateOptions
): PatientWriteResult<PatientUpdateValues> {
    if (!isSealedPatientAllergies(body.allergies)) return { ok: false, error: 'Le allergie devono essere cifrate.' };
    const birthDate = normalizeBirthDateForUpdate(body.birthDate);
    if (!birthDate.ok) {
        return birthDate;
    }

    const updateValues: PatientUpdateValues = {
        firstName: typeof body.firstName === 'string' ? body.firstName : undefined,
        lastName: typeof body.lastName === 'string' ? body.lastName : undefined,
        taxCode: typeof body.taxCode === 'string' ? body.taxCode : undefined,
        identifierType: body.identifierType as PatientIdentifierType | undefined,
        birthDatePrecision: body.birthDatePrecision as BirthDatePrecision | undefined,
        birthYear: body.birthYear as number | null | undefined,
        address: normalizeNullableStringField(body.address),
        phone: normalizeNullableStringField(body.phone),
        caregiver: normalizeNullableStringField(body.caregiver),
        notes: normalizeNullableStringField(body.notes),
        monitoringProfile: normalizeNullableStringField(body.monitoringProfile),
        statusReason: normalizeNullableStringField(body.statusReason),
        archiveReason: normalizeNullableStringField(body.archiveReason),
        archiveNote: normalizeNullableStringField(body.archiveNote),
        aiSummary: normalizeNullableStringField(body.aiSummary),
        aiSummaryGeneratedAt: normalizeOptionalTimestampField(body.aiSummaryGeneratedAt),
        aiSummaryContextHash: normalizeNullableStringField(body.aiSummaryContextHash),
        documentInsights: normalizeNullableStringField(body.documentInsights),
        isAdi: typeof body.isAdi === 'boolean' ? body.isAdi : undefined,
        isArchived: typeof body.isArchived === 'boolean' ? body.isArchived : undefined,
        // WUL-309: set-primary semantics: blank/non-string ids are ignored so the
        // denormalized column stays consistent with patients_to_ambulatories.
        ambulatoryId: normalizePrimaryAmbulatoryIdInput(body.ambulatoryId),
        version: options.expectedVersion + 1,
        birthDate: birthDate.value,
        updatedAt: options.now ?? new Date(),
    };

    const normalizedExemptions = normalizeStructuredPatientField(body.exemptions, { allowUndefined: true });
    if (normalizedExemptions !== undefined) {
        updateValues.exemptions = normalizedExemptions;
    }

    const normalizedDiagnoses = normalizeStructuredPatientField(body.diagnoses, { allowUndefined: true });
    if (normalizedDiagnoses !== undefined) {
        updateValues.diagnoses = normalizedDiagnoses;
    }

    if (body.allergies !== undefined) updateValues.allergies = body.allergies;

    if (body.isArchived === false) {
        updateValues.archiveReason = null;
        updateValues.archiveNote = null;
    }

    if (!hasPatientUpdatableField(updateValues)) {
        return { ok: false, error: 'No valid fields to update' };
    }

    return {
        ok: true,
        values: updateValues,
    };
}
