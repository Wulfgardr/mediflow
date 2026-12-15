import { z } from 'zod';
import { birthDateMatchesTaxCode, formatPatientNamePart, isValidItalianTaxCode } from '@/lib/patient-identity';
import type { Patient } from '@/lib/db';

const nome = z.string().trim().min(1).max(120).regex(/^\p{L}[\p{L}\p{M} .'’ʼ\p{Pd}]*$/u).transform(formatPatientNamePart);
function tripla(valore: string, proprio: boolean) {
    const lettere = valore.normalize('NFD').toUpperCase().replace(/[^A-Z]/gu, '');
    const consonanti = lettere.replace(/[AEIOU]/gu, '');
    if (proprio && consonanti.length >= 4) return consonanti.charAt(0) + consonanti.slice(2, 4);
    return (consonanti + lettere.replace(/[^AEIOU]/gu, '') + 'XXX').slice(0, 3);
}

const data = z.iso.date().refine(v => v <= new Date().toISOString().slice(0, 10));
const fonte = z.strictObject({
    portale: z.enum(['FSE', 'SGDT']), riferimento: z.string().trim().min(1).max(180).regex(/^[^\r\n]+$/u),
    data, consultazione: data, lettura: z.enum(['estratto', 'scheda', 'testo integrale']),
}).refine(f => f.data <= f.consultazione);

const schema = z.strictObject({
    nome, cognome: nome, cf: z.string().trim().refine(isValidItalianTaxCode).toUpperCase(),
    nascita: data, fonti: z.array(fonte).min(1).max(8),
}).refine(p => birthDateMatchesTaxCode(p.cf, p.nascita)
    && p.cf.startsWith(tripla(p.cognome, false) + tripla(p.nome, true)));

export function leggiAnagrafica(input: unknown, conCredenziali: boolean) {
    const risultato = conCredenziali ? z.strictObject({ segreto: z.string().min(1).max(256), paziente: schema }).safeParse(input)
        : schema.transform(paziente => ({ paziente, segreto: undefined })).safeParse(input);
    if (!risultato.success) throw new Error('Controlla anagrafica e fonti. Con --credenziali-stdin indica solo segreto e paziente, senza PIN di conferma.');
    return risultato.data;
}

export async function anagrafica(p: z.output<typeof schema>, crea: boolean, fissaSede: (id: string) => void) {
    const { db } = await import('@/lib/db');
    const signal = db.getSessionReadSignal();
    const contesto = async () => {
        const risposta = await fetch('/api/patients/create-context', { signal, cache: 'no-store' });
        if (!risposta.ok) throw new Error('Sede non disponibile.');
        return z.object({ version: z.literal(1), ambulatoryId: z.string().min(1), nonce: z.string(), expiresAt: z.int() }).parse(await risposta.json());
    };
    const sede = await contesto();
    fissaSede(sede.ambulatoryId);
    const note = ['Fonti dell’anagrafica · documenti non allegati in questo inserimento', ...p.fonti.map(f =>
        `${f.portale} · ${f.riferimento} del ${f.data} (${f.lettura}, consultazione del ${f.consultazione})`)].join('\n');
    const leggi = async (verifica = false) => {
        const elenco = await db.patients.toArray({ signal, rejectAuthUnavailable: true });
        if ((await contesto()).ambulatoryId !== sede.ambulatoryId) return false;
        signal.throwIfAborted();
        const stessaPersona = (r: Patient) => r.firstName.toUpperCase() === p.nome.toUpperCase()
            && r.lastName.toUpperCase() === p.cognome.toUpperCase() && r.birthDate?.toISOString().slice(0, 10) === p.nascita;
        const candidati = elenco.filter(r => r.taxCode?.trim().toUpperCase() === p.cf || stessaPersona(r));
        const [r] = candidati;
        if (!r) return null;
        if (candidati.length !== 1 || r.isArchived || r.deletedAt || r.taxCode !== p.cf
            || (r.identifierType ?? 'cf') !== 'cf' || !stessaPersona(r)) return false;
        return verifica && r.notes !== note ? false : r.id;
    };
    const trovato = await leggi();
    if (trovato === false) return 'da verificare';
    if (trovato) return 'esistente';
    if (!crea) return 'assente';
    const id = crypto.randomUUID();
    const ora = new Date();
    return db.patients.add({ id, notes: note, firstName: p.nome, lastName: p.cognome, taxCode: p.cf, identifierType: 'cf',
            birthDate: new Date(p.nascita), birthDatePrecision: 'exact', address: '', phone: '', createdAt: ora, updatedAt: ora },
        { createContext: { ...sede, signal, isCurrent: () => !signal.aborted } })
        .then(() => leggi(true)).then(letto => letto === id ? 'creata' : 'incerta', () => 'incerta');
}
