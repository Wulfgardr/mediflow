import { z } from 'zod';

export const assessment = z.strictObject({
    mode: z.enum(['presenza', 'domicilio', 'remoto', 'per_atti']),
    portals: z.array(z.strictObject({
        itemId: z.string().min(1), portale: z.enum(['FSE', 'SGDT']), consultazione: z.iso.date(),
        riferimento: z.string().trim().min(1).max(180).regex(/^[^\r\n]+$/u),
    })).max(100).default([]),
});
export type VisitAssessment = z.input<typeof assessment>;
export const assessedVisit = z.object({
    assessment: assessment.optional(), visitItems: z.array(z.object({ id: z.string().min(1), sourceEntryId: z.string().min(1),
        kind: z.enum(['diagnosis', 'therapy', 'prosthetic', 'exemption', 'scale', 'checkup']) })).max(100),
});
