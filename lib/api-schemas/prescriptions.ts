import { z } from 'zod';
import {
    dateInputSchema,
    nullableDateInputSchema,
    optionalDateInputSchema,
    optionalTextSchema,
    requiredTextSchema,
} from './common';
import {
    PROSTHETIC_PRESCRIPTION_CATEGORIES,
    PROSTHETIC_PRESCRIPTION_SOURCES,
    PROSTHETIC_PRESCRIPTION_STATUSES,
    SERVICE_PRESCRIPTION_CATEGORIES,
    SERVICE_PRESCRIPTION_ITEM_CONFIDENCES,
    SERVICE_PRESCRIPTION_ITEM_MATCH_STATUSES,
    SERVICE_PRESCRIPTION_PRIORITIES,
    SERVICE_PRESCRIPTION_SOURCES,
    SERVICE_PRESCRIPTION_STATUSES,
} from '../prescription-domain';

// Prescription IDs remain opaque; only omission authorizes ID generation.
const prescriptionCreateIdSchema = z.string().refine((value) => value.trim().length > 0).optional();
// Preserve decimal string callers, but never truncate fractions or parse prefixes.
const prescriptionOrdinalSchema = z.union([
    z.number(),
    z.string().trim().regex(/^[+-]?\d+$/).transform(Number),
]).refine(Number.isSafeInteger).optional();

const prostheticStatusSchema = z.enum(PROSTHETIC_PRESCRIPTION_STATUSES);
const prostheticCategorySchema = z.enum(PROSTHETIC_PRESCRIPTION_CATEGORIES);
export const catalogSelectionSchema = z.object({ entryId: z.string().min(1).max(2048), revision: z.string().regex(/^[a-f0-9]{64}$/) }).strict();
const prostheticSourceSchema = z.enum(PROSTHETIC_PRESCRIPTION_SOURCES);

const serviceStatusSchema = z.enum(SERVICE_PRESCRIPTION_STATUSES);
const serviceCategorySchema = z.enum(SERVICE_PRESCRIPTION_CATEGORIES);
const servicePrioritySchema = z.enum(SERVICE_PRESCRIPTION_PRIORITIES);
const serviceSourceSchema = z.enum(SERVICE_PRESCRIPTION_SOURCES);
const serviceMatchStatusSchema = z.enum(SERVICE_PRESCRIPTION_ITEM_MATCH_STATUSES);
const serviceConfidenceSchema = z.enum(SERVICE_PRESCRIPTION_ITEM_CONFIDENCES);

export const prostheticPrescriptionCreateSchema = z.object({
    catalogSelection: catalogSelectionSchema.optional(),
    id: prescriptionCreateIdSchema,
    patientId: requiredTextSchema,
    prescribedAt: dateInputSchema,
    status: prostheticStatusSchema.optional(),
    category: prostheticCategorySchema.optional(),
    isoCode: optionalTextSchema,
    description: requiredTextSchema,
    measures: optionalTextSchema,
    clinicalReason: optionalTextSchema,
    regionalPrescriptionId: optionalTextSchema,
    supplier: optionalTextSchema,
    collaudoAt: nullableDateInputSchema,
    collaudoOutcome: optionalTextSchema,
    source: prostheticSourceSchema.optional(),
    documentRefs: optionalTextSchema,
    notes: optionalTextSchema,
});

export const prostheticPrescriptionUpdateSchema = z.object({
    catalogSelection: catalogSelectionSchema.nullable().optional(),
    version: z.number().int().positive(),
    prescribedAt: optionalDateInputSchema,
    status: prostheticStatusSchema.optional(),
    category: prostheticCategorySchema.optional(),
    isoCode: optionalTextSchema,
    description: requiredTextSchema.optional(),
    measures: optionalTextSchema,
    clinicalReason: optionalTextSchema,
    regionalPrescriptionId: optionalTextSchema,
    supplier: optionalTextSchema,
    collaudoAt: nullableDateInputSchema,
    collaudoOutcome: optionalTextSchema,
    source: prostheticSourceSchema.optional(),
    documentRefs: optionalTextSchema,
    notes: optionalTextSchema,
});

export const servicePrescriptionCreateSchema = z.object({
    id: prescriptionCreateIdSchema,
    patientId: requiredTextSchema,
    prescribedAt: dateInputSchema,
    status: serviceStatusSchema.optional(),
    category: serviceCategorySchema.optional(),
    priority: servicePrioritySchema.optional(),
    codeSystem: optionalTextSchema,
    serviceCode: optionalTextSchema,
    serviceName: requiredTextSchema,
    clinicalQuestion: optionalTextSchema,
    provider: optionalTextSchema,
    scheduledAt: nullableDateInputSchema,
    performedAt: nullableDateInputSchema,
    reportReceivedAt: nullableDateInputSchema,
    outcomeNote: optionalTextSchema,
    requestReference: optionalTextSchema,
    source: serviceSourceSchema.optional(),
    documentRefs: optionalTextSchema,
    notes: optionalTextSchema,
});

/*
 * Voci da portare allo stesso stato della prescrizione nella stessa transazione
 * (WUL-800). Il client elenca tutte le voci correnti con la versione che ha letto.
 */
export const reviewedServicePrescriptionItemsSchema = z.array(z.object({
    id: requiredTextSchema,
    version: z.number().int().positive(),
}).strict());

export const servicePrescriptionUpdateSchema = z.object({
    version: z.number().int().positive(),
    items: reviewedServicePrescriptionItemsSchema.max(500).optional(),
    prescribedAt: optionalDateInputSchema,
    status: serviceStatusSchema.optional(),
    category: serviceCategorySchema.optional(),
    priority: servicePrioritySchema.nullable().optional(),
    codeSystem: optionalTextSchema,
    serviceCode: optionalTextSchema,
    serviceName: requiredTextSchema.optional(),
    clinicalQuestion: optionalTextSchema,
    provider: optionalTextSchema,
    scheduledAt: nullableDateInputSchema,
    performedAt: nullableDateInputSchema,
    reportReceivedAt: nullableDateInputSchema,
    outcomeNote: optionalTextSchema,
    requestReference: optionalTextSchema,
    source: serviceSourceSchema.optional(),
    documentRefs: optionalTextSchema,
    notes: optionalTextSchema,
});

export const servicePrescriptionItemCreateSchema = z.object({
    id: prescriptionCreateIdSchema,
    prescriptionId: requiredTextSchema,
    ordinal: prescriptionOrdinalSchema,
    status: serviceStatusSchema.optional(),
    category: serviceCategorySchema.nullable().optional(),
    codeSystem: optionalTextSchema,
    serviceCode: optionalTextSchema,
    serviceName: requiredTextSchema,
    catalogEntryId: optionalTextSchema,
    catalogDisplayName: optionalTextSchema,
    matchStatus: serviceMatchStatusSchema.optional(),
    confidence: serviceConfidenceSchema.nullable().optional(),
    evidence: optionalTextSchema,
    notes: optionalTextSchema,
    scheduledAt: nullableDateInputSchema,
    performedAt: nullableDateInputSchema,
    reportReceivedAt: nullableDateInputSchema,
    outcomeNote: optionalTextSchema,
});

export const servicePrescriptionItemUpdateSchema = z.object({
    version: z.number().int().positive(),
    ordinal: prescriptionOrdinalSchema,
    status: serviceStatusSchema.optional(),
    category: serviceCategorySchema.nullable().optional(),
    codeSystem: optionalTextSchema,
    serviceCode: optionalTextSchema,
    serviceName: requiredTextSchema.optional(),
    catalogEntryId: optionalTextSchema,
    catalogDisplayName: optionalTextSchema,
    matchStatus: serviceMatchStatusSchema.optional(),
    confidence: serviceConfidenceSchema.nullable().optional(),
    evidence: optionalTextSchema,
    notes: optionalTextSchema,
    scheduledAt: nullableDateInputSchema,
    performedAt: nullableDateInputSchema,
    reportReceivedAt: nullableDateInputSchema,
    outcomeNote: optionalTextSchema,
});

export type ProstheticPrescriptionCreatePayload = z.infer<typeof prostheticPrescriptionCreateSchema>;
export type ProstheticPrescriptionUpdatePayload = z.infer<typeof prostheticPrescriptionUpdateSchema>;
export const SERVICE_PRESCRIPTION_SET_MAX_ENTRIES = 50;

const servicePrescriptionSetBodySchema = z.record(z.string(), z.unknown());

export const servicePrescriptionSetCreateSchema = z.object({
    entries: z.array(z.union([
        z.object({ prescription: servicePrescriptionSetBodySchema, item: servicePrescriptionSetBodySchema }).strict(),
        z.object({ prescription: servicePrescriptionSetBodySchema, items: z.array(servicePrescriptionSetBodySchema).min(1).max(SERVICE_PRESCRIPTION_SET_MAX_ENTRIES) }).strict(),
    ])).min(1).max(SERVICE_PRESCRIPTION_SET_MAX_ENTRIES),
}).strict();

export type ServicePrescriptionCreatePayload = z.infer<typeof servicePrescriptionCreateSchema>;
export type ServicePrescriptionUpdatePayload = z.infer<typeof servicePrescriptionUpdateSchema>;
export type ServicePrescriptionItemCreatePayload = z.infer<typeof servicePrescriptionItemCreateSchema>;
export type ServicePrescriptionItemUpdatePayload = z.infer<typeof servicePrescriptionItemUpdateSchema>;
