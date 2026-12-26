import { z } from 'zod';

const count = z.int().nonnegative();
const summary = z.object({
  durationMs: count,
  measurements: z.array(z.object({
    id: z.enum(['1', '2', '3', '4b', '4a-alternativa', '5-alternativa']),
    modo: z.enum(['puntatore', 'tastiera']),
    gesti: count, clic: count, tasti: count, comandi: count, fermateDataOra: count,
    rispostaPeggioreMs: z.number().nonnegative(),
  })),
});

export function publicGestureReport(report) {
  const parsed = summary.safeParse(report);
  if (!parsed.success) throw new Error('Invalid gesture measurements');
  return parsed.data;
}
