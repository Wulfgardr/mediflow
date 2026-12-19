export const PROSTHETIC_PRESCRIPTION_STATUSES = ['draft', 'prescribed', 'submitted', 'authorized', 'delivered', 'tested', 'cancelled'] as const;
export const PROSTHETIC_PRESCRIPTION_CATEGORIES = ['standard', 'oxygen', 'repair', 'replacement', 'trial', 'other'] as const;
export const PROSTHETIC_PRESCRIPTION_SOURCES = ['manual', 'document_review'] as const;

export const SERVICE_PRESCRIPTION_STATUSES = ['prescribed', 'booked', 'performed', 'report_received', 'cancelled'] as const;
export const SERVICE_PRESCRIPTION_CATEGORIES = ['lab', 'imaging', 'visit', 'rehab', 'screening', 'procedure', 'other'] as const;
export const SERVICE_PRESCRIPTION_PRIORITIES = ['U', 'B', 'D', 'P', 'routine', 'unknown'] as const;
export const SERVICE_PRESCRIPTION_SOURCES = ['manual', 'document_review', 'legacy_therapy_cleanup'] as const;
export const SERVICE_PRESCRIPTION_ITEM_MATCH_STATUSES = ['unmatched', 'candidate', 'matched', 'manual', 'not_found'] as const;
export const SERVICE_PRESCRIPTION_ITEM_CONFIDENCES = ['high', 'medium', 'low'] as const;

type LiteralTuple = readonly [string, ...string[]];

function asSet<T extends LiteralTuple>(values: T): ReadonlySet<T[number]> {
    return new Set(values);
}

export const PROSTHETIC_PRESCRIPTION_STATUS_SET = asSet(PROSTHETIC_PRESCRIPTION_STATUSES);
export const PROSTHETIC_PRESCRIPTION_CATEGORY_SET = asSet(PROSTHETIC_PRESCRIPTION_CATEGORIES);
export const PROSTHETIC_PRESCRIPTION_SOURCE_SET = asSet(PROSTHETIC_PRESCRIPTION_SOURCES);
export const SERVICE_PRESCRIPTION_STATUS_SET = asSet(SERVICE_PRESCRIPTION_STATUSES);
export const SERVICE_PRESCRIPTION_CATEGORY_SET = asSet(SERVICE_PRESCRIPTION_CATEGORIES);
export const SERVICE_PRESCRIPTION_PRIORITY_SET = asSet(SERVICE_PRESCRIPTION_PRIORITIES);
export const SERVICE_PRESCRIPTION_SOURCE_SET = asSet(SERVICE_PRESCRIPTION_SOURCES);
export const SERVICE_PRESCRIPTION_ITEM_MATCH_STATUS_SET = asSet(SERVICE_PRESCRIPTION_ITEM_MATCH_STATUSES);
export const SERVICE_PRESCRIPTION_ITEM_CONFIDENCE_SET = asSet(SERVICE_PRESCRIPTION_ITEM_CONFIDENCES);

export function parsePrescriptionDate(value: unknown): Date | null {
    if (!value) return null;
    const parsed = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(parsed.getTime()) ? null : parsed;
}

export function parseOptionalPrescriptionDate(value: unknown): Date | null | undefined {
    if (value === undefined) return undefined;
    if (value === null || value === '') return null;
    const parsed = value instanceof Date ? value : new Date(value as string | number);
    return Number.isNaN(parsed.getTime()) ? undefined : parsed;
}

export function optionalPrescriptionText(value: unknown): string | null {
    return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

export function optionalPrescriptionTextForUpdate(value: unknown): string | null | undefined {
    if (value === undefined) return undefined;
    if (value === null) return null;
    return typeof value === 'string' ? value.trim() || null : undefined;
}
export function isAllowedPrescriptionValue<T extends string>(
    values: ReadonlySet<T>,
    value: string | null | undefined
): value is T {
    return typeof value === 'string' && values.has(value as T);
}

const SERVICE_CATEGORY_PATTERNS = [
    ['procedure', /^(?:elettrocardiogramma|ecg)\b/u],
    ['lab', /\b(?:esam[ei]\s+(?:ematici|del\s+sangue)|emocromo|emoglobina|creatinin\w*|glicemia|hba1c|urine|urino?coltura|colesterolo|pcr|proteina c reattiva|prelievo|laboratorio)\b/],
    ['imaging', /\b(?:ecografi\w*|ecocolordoppler|eco|rx|radiografi\w*|tac|tc|rmn?|risonanza|spirometria|tomografi\w*|mammografi\w*)\b/],
    ['rehab', /\b(?:fisioterapia|fisiokinesiterapia|riabilitazione|riabilitativa|fkt)\b/],
    ['screening', /\bscreening\b/],
    ['visit', /\b(?:visit[ae]|consulto|consulenza|controllo specialistico)\b/],
    ['procedure', /\b(?:procedura|prestazione|ecg|elettrocardiogramma|endoscopia|colonscopia|gastroscopia|biopsia|infiltrazione)\b/],
] as const;

export function inferServicePrescriptionCategory(text: string): typeof SERVICE_PRESCRIPTION_CATEGORIES[number] {
    const normalized = text.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
    return SERVICE_CATEGORY_PATTERNS.find(([, pattern]) => pattern.test(normalized))?.[0] ?? 'other';
}
