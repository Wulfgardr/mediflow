import { z } from 'zod';
import { birthDateMatchesTaxCode, formatPatientNamePart, isValidItalianTaxCode } from '@/lib/patient-identity';
import type { Patient } from '@/lib/db';

const nome = z.string().trim().min(1).max(120).regex(/^\p{L}[\p{L}\p{M} .'’ʼ\p{Pd}]*$/u).transform(formatPatientNamePart);
function tripla(valore: string, proprio: boolean) {
    const lettere = valore.normalize('NFD').toUpperCase().replace(/[^A-Z]/gu, '');
    const consonanti = lettere.replace(/[AEIOU]/gu, '');
    if (proprio && consonanti.length >= 4) return consonanti[0] + consonanti.slice(2, 4);
    return (consonanti + lettere.replace(/[^AEIOU]/gu, '') + 'XXX').slice(0, 3);
}

const schema = z.object({
    nome, cognome: nome, cf: z.string().trim().toUpperCase().refine(isValidItalianTaxCode),
    nascita: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
}).strict().refine(p => birthDateMatchesTaxCode(p.cf, p.nascita)
    && p.cf.startsWith(tripla(p.cognome, false) + tripla(p.nome, true)));

export async function leggiAnagrafica(conCredenziali: boolean) {
    try {
        let testo = '';
        process.stdin.setEncoding('utf8');
        for await (const parte of process.stdin) {
            testo += parte;
            if (testo.length > 4096) throw new Error();
        }
        const dati = JSON.parse(testo);
        const paziente = schema.parse(conCredenziali ? dati.paziente : dati);
        return { paziente, credenziali: conCredenziali ? (await import('./credenziali')).validaCredenziali(dati) : null };
    } catch { throw new Error('Controlla nome, cognome, codice fiscale e data di nascita nel JSON di ingresso.'); }
}

export async function anagrafica(p: z.output<typeof schema>, crea: boolean) {
    const { db } = await import('@/lib/db');
    const signal = db.getSessionReadSignal();
    const leggi = async () => {
        const elenco = await db.patients.toArray({ signal, rejectAuthUnavailable: true });
        signal.throwIfAborted();
        const stessaPersona = (r: Patient) => r.firstName.toUpperCase() === p.nome.toUpperCase()
            && r.lastName.toUpperCase() === p.cognome.toUpperCase() && r.birthDate?.toISOString().slice(0, 10) === p.nascita;
        const candidati = elenco.filter(r => r.taxCode?.trim().toUpperCase() === p.cf || stessaPersona(r));
        if (!candidati.length) return null;
        const r = candidati[0];
        if (candidati.length !== 1 || r.isArchived || r.deletedAt || r.taxCode !== p.cf
            || (r.identifierType ?? 'cf') !== 'cf' || !stessaPersona(r)) return false;
        return r.id;
    };
    const trovato = await leggi();
    if (trovato === false) return 'da verificare';
    if (trovato) return 'esistente';
    if (!crea) return 'assente';
    const id = crypto.randomUUID();
    const ora = new Date();
    try {
        await db.patients.add({ id, firstName: p.nome, lastName: p.cognome, taxCode: p.cf, identifierType: 'cf',
            birthDate: new Date(p.nascita), birthDatePrecision: 'exact', address: '', phone: '', createdAt: ora, updatedAt: ora });
        if (await leggi() === id) return 'creata';
    } catch { return 'incerta'; }
    return 'incerta';
}
