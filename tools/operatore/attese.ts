import { createHash, randomUUID } from 'node:crypto';
import { lstatSync, mkdirSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';
import { isLockedDataPlaceholder } from '@/lib/locked-field-guard';
import { scriviFilePrivato } from './ambiente';
import { contesto } from './anagrafica';
import type { accedi } from './sessione';

type Sessione = Awaited<ReturnType<typeof accedi>>;
const protocollo = { schema: 'mediflow-operatore-attese/1', op: 'waits' };
export const nonLette = (status: 'denied' | 'unavailable') => ({ ...protocollo, status });
const indirizzo = '/api/patients?view=awaiting-reports&limit=0';
const testo = z.string().trim().min(1).max(2048).refine(value => !isLockedDataPlaceholder(value)
    && !/ENC2?:|[\p{Cc}\p{Cf}]|[A-Z]{6}[\dLMNPQRST]{2}[A-Z][\dLMNPQRST]{2}[A-Z][\dLMNPQRST]{3}[A-Z]|(?:STP|ENI)\d{13}/iu.test(value));
const attesa = z.strictObject({ wait_ref: z.string().regex(/^wt_[a-f0-9]{64}$/u), firstName: z.string(), lastName: z.string(),
    since: z.iso.date(), exam: z.string() });

export function permessoAttese(cartella: string, lettura = true) {
    const file = join(cartella, 'attese.json');
    function leggi() {
        return lstatSync(file, { throwIfNoEntry: false })?.isFile() ? readFileSync(file, 'utf8') : '';
    }
    const iniziale = lettura ? leggi() : '';
    return {
        presente: Boolean(iniziale),
        revoca() { rmSync(file, { force: true }); },
        async usa(sessione: Sessione, fissaSede: (id: string) => void, autorizza = false) {
            const { db } = await import('@/lib/db');
            const signal = db.getSessionReadSignal(), sede = (await contesto(signal)).ambulatoryId;
            const ambito = createHash('sha256').update(JSON.stringify([sessione.utente.id, sessione.archivio, sede])).digest('hex');
            if (autorizza) {
                mkdirSync(cartella, { recursive: true, mode: 0o700 });
                scriviFilePrivato(file, JSON.stringify({ ambito, nonce: randomUUID() }));
                return;
            }
            if (!z.strictObject({ ambito: z.literal(ambito), nonce: z.uuid() }).safeParse(JSON.parse(iniziale)).success || leggi() !== iniziale) return nonLette('denied');
            fissaSede(sede);
            const risposta = await fetch(indirizzo, { signal, cache: 'no-store' });
            if (!risposta.ok) return nonLette('unavailable');
            const [lista] = z.tuple([z.strictObject({ site: z.literal(sede), generation: z.literal(sessione.archivio), complete: z.literal(true),
                read_at: z.iso.datetime(), threshold_days: z.int().positive(), recent: z.int().nonnegative(), waits: z.array(attesa).max(500),
            })]).parse(await risposta.json());
            const waits = await Promise.all(lista.waits.map(async row => {
                const exam = row.exam.startsWith('ENC:') ? await db.decryptPatientProfileReviewNotes(row.exam) : row.exam;
                const patient = await db.decryptPatientProfileReviewRecipient(row);
                return { wait_ref: row.wait_ref, patient: testo.parse(patient), exam: testo.parse(exam), since: row.since };
            }));
            if (new Set(waits.map(row => row.wait_ref)).size !== waits.length) return nonLette('unavailable');
            if ((await contesto(signal)).ambulatoryId !== sede || leggi() !== iniziale) return nonLette('denied');
            signal.throwIfAborted();
            const { complete, recent, threshold_days, read_at } = lista;
            return { ...protocollo, status: 'ok', complete, recent, threshold_days, read_at, waits };
        },
    };
}
