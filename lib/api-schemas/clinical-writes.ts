import { clinicalDayInRome } from '../clinical-date';
import { z } from 'zod';
import {
    dateInputSchema,
    nullableDateInputSchema,
    optionalIdSchema,
    optionalTextSchema,
    requiredTextSchema,
} from './common';

// Checkup IDs are opaque and preserved; only omission authorizes generation.
export const checkupCreateIdSchema = z.string().refine(value => value.trim().length > 0).optional();

export const checkupCreateSchema = z.object({
    id: checkupCreateIdSchema,
    patientId: requiredTextSchema,
    date: dateInputSchema,
    title: requiredTextSchema,
    notes: optionalTextSchema,
    status: z.string().optional(),
    source: z.string().optional(),
});

export const therapyCreateSchema = z.object({
    id: optionalIdSchema,
    patientId: requiredTextSchema,
    drugName: requiredTextSchema,
    aic: optionalTextSchema,
    atc: optionalTextSchema,
    activePrinciple: optionalTextSchema,
    dosage: requiredTextSchema,
    motivation: optionalTextSchema,
    diagnosisCode: optionalTextSchema,
    diagnosisName: optionalTextSchema,
    status: z.string().optional(),
    startDate: dateInputSchema,
    endDate: nullableDateInputSchema,
});

const reportedTherapy = therapyCreateSchema.extend({
    startDate: dateInputSchema.nullable(),
    reportedOn: z.string().date().refine(day => day <= clinicalDayInRome()).optional(),
    reportSource: z.enum(['patient', 'document', 'caregiver', 'clinician']).optional(),
});
const validReport = (v: Pick<z.output<typeof reportedTherapy>, 'status' | 'reportedOn' | 'reportSource' | 'endDate' | 'startDate'>) => v.status === 'unverified' ? !v.reportedOn && !v.reportSource && !v.endDate : Boolean(v.reportedOn) === Boolean(v.reportSource) && (v.startDate !== null || !!v.reportedOn);
export const webTherapyCreateSchema = reportedTherapy.refine(validReport);
export const visitTherapySchema = reportedTherapy.omit({ id: true, patientId: true }).strict().refine(validReport);

export const therapyUpdateSchema = therapyCreateSchema.omit({ id: true, patientId: true })
    .partial({ drugName: true, dosage: true, startDate: true }).extend({ startDate: dateInputSchema.nullable().optional() });
