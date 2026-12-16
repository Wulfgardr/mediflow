import { z } from 'zod';

const used = z.number().nonnegative().nullable();
export const executionQuota = z.strictObject({
    primaryUsedPercent: used, secondaryUsedPercent: used, includedUsage: z.enum(['available', 'exhausted']),
    creditAvailability: z.enum(['available', 'unavailable', 'not_reported']),
}).refine(row => {
    const highest = Math.max(row.primaryUsedPercent ?? -1, row.secondaryUsedPercent ?? -1);
    return highest >= 0 && (row.includedUsage === 'exhausted' ? row.creditAvailability === 'available' : highest < 100);
}).readonly();
export type ExecutionQuotaView = z.infer<typeof executionQuota>;
export function parseExecutionQuotaView(value: unknown): ExecutionQuotaView {
    const parsed = executionQuota.safeParse(value);
    if (!parsed.success) throw new Error('invalid_response');
    return parsed.data;
}
export function executionQuotaMessage(view: ExecutionQuotaView): string {
    const current = view.includedUsage === 'exhausted'
        ? 'Quota inclusa esaurita. OpenAI segnala che potresti avere crediti disponibili.'
        : 'La quota inclusa risulta disponibile.';
    return current + ' Decidi tu se procedere. OpenAI verifica la disponibilità a ogni richiesta.';
}
