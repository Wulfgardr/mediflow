import { z } from 'zod';
import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { comandoOperatore, contatori, eventoOperatore, riferimento } from '@/lib/operator-audit';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { anagrafica, schema, leggiRichiesta, documentiRichiesti, identita, contesto } from './anagrafica';
import { leggiConfronto, riconcilia } from './recapiti';
import { installaAmbienteOperatore, scriviFilePrivato } from './ambiente';
import { avviaSeServe, revisioneInEsecuzione } from './avvio';
import { nonLette, permessoAttese } from './attese';
import {
    fermoPerRifiuto, leggiIngresso, validaCredenziali, leggiCredenzialiDalPortachiavi, rimuoviCredenzialiDalPortachiavi, salvaCredenzialiNelPortachiavi,
} from './credenziali';

declare const USO: string;

const CARTELLA_STATO = process.env.MEDIFLOW_OPERATORE_STATO
    || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'MediFlow Operatore') : path.join(os.homedir(), '.mediflow-operatore'));

const conteggi: Record<string, number> = {};
function stampa(valore: object) {
    for (const key of contatori.options) {
        const value = Reflect.get(valore, key);
        const numero = Array.isArray(value) ? value.length : value;
        if (Number.isSafeInteger(numero)) conteggi[key] = numero;
    }
    process.stdout.write(`${JSON.stringify(valore, null, 2)}\n`); }
function avviso(messaggio: string) { process.stderr.write(`${messaggio}\n`); }

async function main(argv: string[]): Promise<number> {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        rif: { type: 'string', multiple: true }, lotto: { type: 'boolean' }, 'applica-verificate': { type: 'boolean' }, crea: { type: 'boolean' }, url: { type: 'string' }, 'credenziali-stdin': { type: 'boolean' }, avvia: { type: 'boolean' },
        cartella: { type: 'string' }, estrazione: { type: 'string' }, ricevuta: { type: 'string' },
        'condividi-attese': { type: 'boolean' }, 'senza-creare': { type: 'boolean' }, 'senza-applicare': { type: 'boolean' }, aiuto: { type: 'boolean', short: 'h' },
    } });
    const [comando = ''] = positionals;
    if (!comando || values.aiuto) { process.stdout.write(USO); return comando ? 0 : 2; }
    const riferimentoUnico = z.tuple([riferimento]).transform(([rif]) => rif);
    const opzioni = z.object({ comando: comandoOperatore,
        rif: comando === 'registro' ? riferimentoUnico : riferimentoUnico.optional() }).safeParse({ comando, rif: values.rif });
    if (!opzioni.success) return 2;
    const rif = opzioni.data.rif ?? null;
    let impronte: string[] = [];
    const locale = path.join(CARTELLA_STATO, 'audit.jsonl');
    let attiva = false;
    let esito = 1;
    try {
        if (comando === 'attese') {
            if (positionals.length !== 1 || Object.keys(values).length) return esito = 2;
            esito = await esegui().catch(() => 4);
            if (esito) stampa(nonLette(esito === 3 ? 'denied' : 'unavailable'));
            return 0;
        }
        esito = await esegui();
        return esito;
    } finally {
        const evento = eventoOperatore.parse({ comando, rif, esito, conteggi, impronte });
        try {
            const inviato = attiva && await fetch('/api/system/audit', { method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify(evento) }).then(r => r.ok, () => false);
            if (!inviato) {
                if (attiva) avviso('Audit del server non confermato. Evento conservato nel registro locale.');
                mkdirSync(CARTELLA_STATO, { recursive: true, mode: 0o700 });
                appendFileSync(locale, JSON.stringify({ ...evento, data: new Date() }) + '\n', { mode: 0o600 });
            }
        } finally {
            if (attiva) await (await import('./sessione')).chiudiSessione();
        }
    }
    async function esegui() {
        const consentite = ['url', 'avvia', 'rif', 'credenziali-stdin'];
        if (comando === 'configura') consentite.push('condividi-attese');
        if (comando === 'anagrafica') consentite.push('crea');
        if (comando === 'dossier') consentite.push('lotto', 'applica-verificate', 'cartella', 'estrazione', 'ricevuta', 'senza-creare', 'senza-applicare');
        if (positionals.length !== 1 || Object.keys(values).some(k => !consentite.includes(k))) return 2;
        const origin = values.url ?? `http://127.0.0.1:${process.env.PORT || '3000'}`;
        const installazione = process.env.MEDIFLOW_OPERATORE_INSTALLAZIONE || path.resolve(import.meta.dirname ?? process.cwd(), '..', '..');
        const fermo = fermoPerRifiuto(CARTELLA_STATO);

        const permesso = permessoAttese(CARTELLA_STATO, comando === 'attese');
        if (comando === 'attese' && !permesso.presente) return 3;
        if (comando === 'spegni') {
            permesso.revoca();
            await rimuoviCredenzialiDalPortachiavi();
            stampa({ operatore: 'spento' });
            return 0;
        }
        if (comando === 'avvia' || values.avvia) {
            const esito = await avviaSeServe({ origin, installazione, cartellaStato: CARTELLA_STATO, attesaMs: 240_000 });
            if (comando === 'avvia') { stampa({ mediflow: esito.avviato ? 'avviato' : 'già attivo', revisione: esito.revisione }); return 0; }
        }
        const stato = async (archivio: unknown, acceso: boolean) => {
            stampa({ mediflow: await revisioneInEsecuzione(origin) ?? 'non risponde', operatore: acceso ? 'acceso' : 'spento', archivio,
                ...(fermo.attivo() ? { fermo: fermo.motivo() } : {}) });
            return 0;
        };
        if (comando === 'stato' && (fermo.attivo() || !await revisioneInEsecuzione(origin))) {
            return stato(null, await leggiCredenzialiDalPortachiavi().then(() => true, () => false));
        }
        const configurazione = comando === 'configura';
        if (!configurazione && fermo.attivo()) {
            avviso(`Operatore fermo: ${fermo.motivo()}. Ripeti «configura» con le credenziali giuste.`);
            return 3;
        }
        const daStdin = configurazione || Boolean(values['credenziali-stdin']);
        const confronto = ['recapiti', 'riconcilia', 'documenti', 'scheda'].includes(comando);
        const singolo = comando === 'dossier' && !values.lotto;
        const dati = singolo || daStdin || confronto || comando === 'anagrafica' ? await leggiIngresso() : null;
        const ingresso = comando === 'anagrafica' ? leggiRichiesta(schema, dati, daStdin) : null;
        const atteso = singolo ? leggiRichiesta(identita, dati, daStdin, true) : null;
        const richiesta = comando === 'scheda' ? leggiRichiesta(identita, dati, daStdin) : comando === 'documenti' ? leggiRichiesta(documentiRichiesti, dati, daStdin) : confronto ? leggiConfronto(dati, daStdin, comando) : null;
        if (values.lotto && z.object({ paziente: z.json() }).safeParse(dati).success) return 2;
        const accesso = ingresso ?? richiesta ?? atteso;
        const fonte = z.object({ sha256: z.union([z.string(), z.array(z.string())]) }).safeParse(richiesta?.paziente).data;
        if (fonte) impronte = [fonte.sha256].flat();
        const ambiente = installaAmbienteOperatore({ origin, storageFile: path.join(CARTELLA_STATO, 'lavorazioni.json') });
        const credenziali = accesso?.segreto ? accesso : daStdin ? (['registro', 'stato'].includes(comando))
            ? { segreto: z.strictObject({ segreto: z.string().min(1).max(256) }).parse(dati).segreto }
            : validaCredenziali(dati) : await leggiCredenzialiDalPortachiavi().catch(error => { if (comando !== 'stato') throw error; return null; });
        if (!credenziali?.segreto) return stato(null, false);
        const { accedi, AccessoRifiutato } = await import('./sessione');
        let sessione;
        try { sessione = await accedi(credenziali.segreto, ['configura', 'accedi'].includes(comando)); attiva = true; }
        catch (error) {
            if (error instanceof AccessoRifiutato && [400, 401, 403, 423, 429].includes(error.stato)) {
                if (!configurazione) fermo.imposta(error.message);
                avviso(`${error.message} L’operatore si ferma per non bloccare l’account.`);
                return 3;
            }
            throw error;
        }
        if (['registro', 'stato'].includes(comando)) {
            const risposta = await fetch('/api/system/audit?view=' + (comando === 'stato' ? 'archive' : 'operator&rif=' + rif));
            if (!risposta.ok) throw new Error('Lettura amministrativa non disponibile.');
            const risultato = await risposta.json();
            if (comando === 'stato') return stato(risultato, true);
            const riga = eventoOperatore.extend({ data: z.iso.datetime() });
            const locali = existsSync(locale) ? readFileSync(locale, 'utf8').split('\n').filter(Boolean)
                .map(line => riga.parse(JSON.parse(line))).filter(e => e.rif === rif) : [];
            stampa({ ...risultato, locali });
            return 0;
        }
        const versione = { revisione: await revisioneInEsecuzione(origin), generazione: sessione.archivio };
        if (configurazione) {
            permesso.revoca();
            await salvaCredenzialiNelPortachiavi(credenziali);
            if (values['condividi-attese']) await permesso.usa(sessione, ambiente.fissaSede, true);
            fermo.togli();
            stampa({ operatore: 'acceso', agentiRinnovati: sessione.agentiRinnovati, attese: Boolean(values['condividi-attese']) });
            return 0;
        }
        if (comando === 'attese') {
            const risposta = await permesso.usa(sessione, ambiente.fissaSede);
            if (risposta?.status !== 'ok') return risposta?.status === 'denied' ? 3 : 4;
            stampa(risposta);
            return 0;
        }
        if (comando === 'accedi') { stampa({ accesso: 'riuscito', ruolo: sessione.utente.role, agentiRinnovati: sessione.agentiRinnovati }); return 0; }
        if (richiesta) {
            const risultato = await riconcilia(richiesta.paziente, ambiente.fissaSede).catch(() => ({ esito: 'da verificare' }));
            stampa(['scheda', 'documenti'].includes(comando) ? { ...versione, ...risultato } : risultato);
            return ['scheda', 'documenti', 'anteprima', 'invariato', 'verificato', 'riepilogo'].includes(risultato.esito) ? 0 : 4;
        }
        if (ingresso) {
            const scheda = await anagrafica(ingresso.paziente, Boolean(values.crea), ambiente.fissaSede).catch(() => 'da verificare');
            stampa({ scheda });
            return ['incerta', 'da verificare'].includes(scheda) ? 4 : 0;
        }
        if (comando === 'dossier') {
            if (!values.cartella) { avviso('Serve --cartella.'); return 2; }
            const { importaDossier } = await import('./dossier');
            ambiente.fissaSede((await contesto(new AbortController().signal)).ambulatoryId);
            const riepilogo = await importaDossier({
                atteso: atteso?.paziente, verificate: Boolean(values['applica-verificate']),
                cartella: values.cartella, estrazione: values.estrazione ?? null, pin: validaCredenziali(credenziali).pin,
                creaSchede: !values['senza-creare'] && !values['senza-applicare'], applica: !values['senza-applicare'], avanzamento: avviso,
            });
            const { esiti, ...aggregati } = riepilogo;
            impronte = [...new Set(esiti.flatMap(e => e.fonti.map(f => f.sha256)))];
            if (values.ricevuta) scriviFilePrivato(values.ricevuta, `${JSON.stringify({ ...versione, ...aggregati, esiti }, null, 2)}\n`);
            stampa({ ...versione, ...aggregati });
            return esiti.some(r => r.scheda === 'incerta' || r.originaliFalliti || r.incerto) ? 5
                : esiti.some(r => !['creata', 'esistente'].includes(r.scheda) || r.originaliSaltati) ? 4 : 0;
        }
        return 2;
    }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    avviso(error instanceof Error ? (process.env.MEDIFLOW_OPERATORE_DIAGNOSI === '1' ? error.stack ?? error.message : error.message) : 'Errore dell’operatore.');
    process.exitCode = 1;
});
