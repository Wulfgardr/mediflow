import { writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';

import { anagrafica, leggiAnagrafica } from './anagrafica';
import { leggiConfronto, riconcilia } from './recapiti';
import { installaAmbienteOperatore } from './ambiente';
import { avviaSeServe, revisioneInEsecuzione } from './avvio';
import {
    fermoPerRifiuto, leggiIngresso, validaCredenziali, leggiCredenzialiDalPortachiavi, rimuoviCredenzialiDalPortachiavi, salvaCredenzialiNelPortachiavi,
} from './credenziali';

declare const USO: string;

const CARTELLA_STATO = process.env.MEDIFLOW_OPERATORE_STATO
    || (process.platform === 'darwin' ? path.join(os.homedir(), 'Library', 'Application Support', 'MediFlow Operatore') : path.join(os.homedir(), '.mediflow-operatore'));

function stampa(valore: unknown) { process.stdout.write(`${JSON.stringify(valore, null, 2)}\n`); }
function avviso(messaggio: string) { process.stderr.write(`${messaggio}\n`); }

async function main(argv: string[]): Promise<number> {
    const { values, positionals } = parseArgs({ args: argv, allowPositionals: true, options: {
        crea: { type: 'boolean' }, url: { type: 'string' }, 'credenziali-stdin': { type: 'boolean' }, avvia: { type: 'boolean' },
        cartella: { type: 'string' }, estrazione: { type: 'string' }, ricevuta: { type: 'string' },
        'senza-creare': { type: 'boolean' }, 'senza-applicare': { type: 'boolean' }, aiuto: { type: 'boolean', short: 'h' },
    } });
    const comando = positionals[0];
    if (!comando || values.aiuto) { process.stdout.write(USO); return comando ? 0 : 2; }
    if (values.crea && comando !== 'anagrafica') return 2;
    const origin = values.url ?? `http://127.0.0.1:${process.env.PORT || '3000'}`;
    const installazione = process.env.MEDIFLOW_OPERATORE_INSTALLAZIONE || path.resolve(import.meta.dirname ?? process.cwd(), '..', '..');
    const fermo = fermoPerRifiuto(CARTELLA_STATO);

    if (comando === 'spegni') {
        await rimuoviCredenzialiDalPortachiavi();
        stampa({ operatore: 'spento' });
        return 0;
    }
    if (comando === 'avvia' || values.avvia) {
        const esito = await avviaSeServe({ origin, installazione, cartellaStato: CARTELLA_STATO, attesaMs: 240_000 });
        if (comando === 'avvia') { stampa({ mediflow: esito.avviato ? 'avviato' : 'già attivo', revisione: esito.revisione }); return 0; }
    }
    if (comando === 'stato') {
        const credenziali = await leggiCredenzialiDalPortachiavi().then(() => true, () => false);
        stampa({ mediflow: await revisioneInEsecuzione(origin) ?? 'non risponde', operatore: credenziali ? 'acceso' : 'spento',
            ...(fermo.attivo() ? { fermo: fermo.motivo() } : {}) });
        return 0;
    }

    const configurazione = comando === 'configura';
    if (!configurazione && fermo.attivo()) {
        avviso(`Operatore fermo: ${fermo.motivo()}. Ripeti «configura» con le credenziali giuste.`);
        return 3;
    }
    const daStdin = configurazione || Boolean(values['credenziali-stdin']);
    const confronto = comando === 'recapiti' || comando === 'riconcilia';
    if (confronto && (positionals.length !== 1 || Object.keys(values).some(k => !['avvia', 'url', 'credenziali-stdin'].includes(k)))) return 2;
    const dati = daStdin || confronto || comando === 'anagrafica' ? await leggiIngresso() : null;
    const ingresso = comando === 'anagrafica' ? leggiAnagrafica(dati, daStdin) : null;
    const richiesta = confronto ? leggiConfronto(dati, daStdin, comando) : null;
    const accesso = ingresso ?? richiesta;
    const credenziali = accesso?.segreto ? accesso : daStdin ? validaCredenziali(dati) : await leggiCredenzialiDalPortachiavi();
    const ambiente = installaAmbienteOperatore({ origin, storageFile: path.join(CARTELLA_STATO, 'lavorazioni.json') });
    const { accedi, chiudiSessione, AccessoRifiutato } = await import('./sessione');

    let sessione;
    try { sessione = await accedi(credenziali.segreto); }
    catch (error) {
        if (error instanceof AccessoRifiutato && [400, 401, 403, 423, 429].includes(error.stato)) {
            if (!configurazione) fermo.imposta(error.message);
            avviso(`${error.message} L’operatore si ferma per non bloccare l’account.`);
            return 3;
        }
        throw error;
    }
    try {
        if (configurazione) {
            await salvaCredenzialiNelPortachiavi(credenziali);
            fermo.togli();
            stampa({ operatore: 'acceso', agentiRinnovati: sessione.agentiRinnovati });
            return 0;
        }
        if (comando === 'accedi') { stampa({ accesso: 'riuscito', ruolo: sessione.utente.role, agentiRinnovati: sessione.agentiRinnovati }); return 0; }
        if (richiesta) {
            const risultato = await riconcilia(richiesta.paziente, ambiente.fissaSede).catch(() => ({ esito: 'da verificare' }));
            stampa(risultato);
            return ['anteprima', 'invariato', 'verificato', 'riepilogo'].includes(risultato.esito) ? 0 : 4;
        }
        if (ingresso) {
            const scheda = await anagrafica(ingresso.paziente, Boolean(values.crea), ambiente.fissaSede).catch(() => 'da verificare');
            stampa({ scheda });
            return scheda === 'incerta' || scheda === 'da verificare' ? 4 : 0;
        }
        if (comando === 'dossier') {
            if (!values.cartella) { avviso('Serve --cartella.'); return 2; }
            const { importaDossier } = await import('./dossier');
            const riepilogo = await importaDossier({
                cartella: values.cartella, estrazione: values.estrazione ?? null, pin: validaCredenziali(credenziali).pin,
                creaSchede: !values['senza-creare'] && !values['senza-applicare'], applica: !values['senza-applicare'], avanzamento: avviso,
            });
            const { esiti, ...aggregati } = riepilogo;
            if (values.ricevuta) writeFileSync(values.ricevuta, `${JSON.stringify({ ...aggregati, esiti }, null, 2)}\n`, { mode: 0o600 });
            stampa(aggregati);
            return 0;
        }
        avviso(`Comando sconosciuto: ${comando}`);
        process.stdout.write(USO);
        return 2;
    } finally {
        await chiudiSessione();
    }
}

main(process.argv.slice(2)).then(code => { process.exitCode = code; }, error => {
    avviso(error instanceof Error ? (process.env.MEDIFLOW_OPERATORE_DIAGNOSI === '1' ? error.stack ?? error.message : error.message) : 'Errore dell’operatore.');
    process.exitCode = 1;
});
