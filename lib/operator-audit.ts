import { z } from 'zod';

export const riferimento = z.string().regex(/^rc_[a-f0-9]{12}$/u);
export const comandoOperatore = z.enum(['avvia', 'spegni', 'stato', 'configura', 'accedi', 'recapiti', 'riconcilia', 'anagrafica', 'dossier', 'documenti', 'scheda', 'registro', 'attese']);
export const contatori = z.enum(['documenti', 'gruppi', 'schedeCreate', 'schedeNonCreate', 'schedeAggiornate', 'gruppiDaConfermare',
    'gruppiBloccati', 'originaliSalvati', 'fattiScritti', 'vociDaDecidere', 'compilati', 'righe', 'diagnosi', 'terapie', 'esenzioni',
    'prescrizioni', 'prestazioni', 'ausili', 'invalidita', 'allergie', 'allegati', 'waits', 'recent']);
export const eventoOperatore = z.strictObject({
    comando: comandoOperatore, rif: riferimento.nullable(), esito: z.int().min(0).max(5),
    impronte: z.array(z.string().regex(/^[a-f0-9]{64}$/u)), conteggi: z.partialRecord(contatori, z.int().nonnegative()),
});
export type EventoOperatore = z.output<typeof eventoOperatore>;
