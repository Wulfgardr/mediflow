# ADR 0197 · Contesto clinico locale temporaneo per l'agente

- Stato: accettato
- Data: 2026-11-23
- Collega: ADR 0190 (deposito clinico agente), ADR 0196 (collegamento locale in un clic)
- Aggiornato: 2026-11-27, riferimento del paziente con segreto del collegamento (WUL-967)

## Contesto

Con ADR 0190 e ADR 0196 l'agente locale (oggi Codex con il kit `mf-ambulatorio-kit`, domani qualunque client locale autorizzato) deposita cassette cifrate in MediFlow senza mai aprire il database clinico né leggere la chiave maestra.

Durante una visita o la preparazione di un artefatto clinico (lettera al collega, promemoria per il paziente, relazione, quesito specialistico, certificato anamnestico), il medico può però voler mettere a disposizione dell'agente il quadro essenziale già presente nella scheda aperta di MediFlow (diagnosi, terapie, esenzioni, allergie, ultimi parametri, ultime note, checkup aperti), senza dover dettare tutto a mano e senza aprire una lettura arbitraria dell'archivio da parte dell'agente.

## Decisione

1. **Esportazione esplicita, avviata dal medico dalla scheda paziente.**
   - Dal menu azioni della scheda paziente Web sbloccata il medico può scegliere **Invia a Codex**.
   - Il browser prepara i dati clinici e manda alla rotta Web l’anagrafica necessaria alla redazione. Il codice fiscale della scheda di origine accompagna la richiesta sul solo loopback. La rotta confronta per intero i due codici normalizzati e rifiuta anche uno scambio fra pazienti con identiche ultime quattro posizioni. Il browser può indicare nel contesto solo il flag ADI. Il server rifiuta nome, suffisso del codice fiscale, anno di nascita e riferimenti aggiunti a `patient`.
   - Prima dell’esportazione, la rotta applica ai campi di testo la redazione deterministica dell’ADR 0194. Ai valori noti di `identityKnowledge` aggiunge il suffisso del codice fiscale, se compare da solo in una nota. Le date cliniche restano leggibili nel kit. Per i nomi di terzi e i recapiti valgono i limiti indicati sotto.
   - Il server calcola `patient.cfHash` con HMAC-SHA256 sul codice fiscale normalizzato. La chiave di 32 byte deriva con HKDF-SHA256 dal verificatore della credenziale di registrazione, con un sale casuale di 32 byte e il dominio `mediflow.agent.local-kit.patient-reference.v2`. Il riferimento dà il nome al file e consente al lettore locale di ritrovare quel paziente. Il file v2 contiene nel campo `patient` il riferimento e, quando disponibile, il flag ADI. Il lettore locale riceve la chiave nel file separato `riferimento-pazienti.json`. L’impostazione riservata `agent.localKitPatientReferenceKey` contiene solo il sale con il prefisso `v2:`. Anche un Web precedente che legge tutte le impostazioni ottiene solo il sale.
   - Il segreto nasce al collegamento. Per un kit già attivo, `exportContext` lo installa al primo invio entro una transazione SQLite immediata. Un aggiornamento del formato del file del segreto richiede la pulizia completa dei contesti precedenti. Se la cartella impedisce l’installazione, la rotta risponde con `409 LOCAL_KIT_RECONNECT`. Il medico può riprovare l’invio dopo aver sistemato la cartella. La pubblicazione ricontrolla registrazione, cartella, segreto e generazione sotto lo stesso lock che protegge l’audit e la scrittura del file.
   - Le note restano nel contesto, ripulite (decisione di Leonardo del 26/11/2026). L'avviso che conferma il gesto dice il limite: «Contesto pronto in Codex per 24 ore. Nelle note restano i nomi di chi non è in anagrafica.»
2. **Boundary server loopback con stessi controlli del kit locale.**
   - `GET /api/agent-mandates/local-kit/context`: loopback attestato, sessione Web admin attiva, risposta con solo conteggio e metadati (`exportedAt`, `expiresAt`), mai `cfHash` né testo clinico.
   - `POST /api/agent-mandates/local-kit/context`: loopback attestato, Web mutation headers, `x-mediflow-archive-generation` corrente, nessuna intestazione `Authorization`, collegamento kit locale attivo (`status.connected && status.active`). Verifica lo schema (`<= 128 KiB`), appone `exportedAt` e `expiresAt` (`+24 ore`), scrive atomicamente `0600` (`O_NOFOLLOW`) in `<kitPath>/contesto-pazienti/<cfHash>.json` dentro cartella `0700` fuori da cartelle sincronizzate (iCloud/Documents/Desktop/Downloads), e registra `agent.context.exported` nell’audit con il riferimento come `subject_ref`. La pubblicazione del file avviene dopo l’inserimento della riga di audit e prima del commit. Un errore di scrittura annulla la riga.
   - `DELETE /api/agent-mandates/local-kit/context`: svuota tutti i file di contesto nel kit e registra `agent.context.cleared`.
3. **Scadenza automatica e pulizia alla revoca.**
   - Ogni file scade dopo 24 ore ed è rimosso automaticamente sia in lettura/scrittura lato MediFlow sia lato kit.
   - Scollegare il kit locale (`DELETE /api/agent-mandates/local-kit`) elimina anche tutti i contesti paziente esportati e il segreto, nel kit e in MediFlow. Collegarlo di nuovo crea un segreto nuovo e svuota i contesti. Scollegare revoca anche l'agente: le visite che aveva depositato e non ancora applicate restano bloccate («L'accesso dell'agente che ha depositato la visita è stato revocato.»). Per questo l'aggiornamento al riferimento con segreto non chiede di ricollegare il kit.
   - Il parametro di derivazione è riservato dalla politica delle impostazioni (`isServerOnlySetting`): `GET /api/settings/[key]` risponde `404`, la rotta generica non ha lettura di elenco e nessuna scrittura HTTP generica lo può impostare.
4. **Portabilità verso altri agenti.**
   - Il lettore locale v2 risolve il codice fiscale mediante il segreto del kit. Il lettore v1 riconosce solo il proprio schema. L’aggiornamento e l’eventuale ripristino richiedono la coppia Web e lettore della stessa versione. La prova di ripristino usa la copia sintetica dell’archivio e della cartella del kit presa prima dell’aggiornamento. Il lettore destinato a una chat deve escludere dalla sua uscita il segreto, il riferimento stabile e gli identificativi anche parziali.

## Conseguenze

La prova HTTP usa due pazienti sintetici con lo stesso suffisso, esportati insieme, e verifica la diagnosi associata a ciascun riferimento sul disco. Controlla anche il nome del file, l’audit, le ricevute, la redazione nelle note e la rotazione al nuovo collegamento. Le prove sulle visite pendenti verificano che il primo invio conservi la registrazione che ha depositato la visita. Le prove sulle impostazioni verificano che la chiave resti riservata. [Prova di esportazione](../../lib/security/agent-local-kit-context-http.test.ts) · [Visite pendenti](../../lib/security/agent-local-kit-pending-visits.test.ts) · [Lettura delle impostazioni](../../lib/security/agent-local-kit-reference-secret-read.test.ts)

Limiti che restano:

- Il nome di un terzo che non è in anagrafica (un familiare, una vicina, un collega citati in una nota) esce in chiaro: qui non c'è il livello neurale, come per la chat dell'ADR 0194. Esce anche un recapito del terzo che la redazione non riconosce dalla forma.
- È pseudonimizzazione, non anonimizzazione: il contesto clinico e le date possono bastare a riconoscere la persona.
- Il segreto sta nella stessa cartella del kit che contiene i contesti: chi copia l'intera cartella può confermare un codice fiscale che già conosce. Il riferimento protegge il singolo file letto dal modello o da un altro client, non la cartella intera.
- Il backup di recupero contiene il sale e il verificatore della registrazione perché copia l’intero archivio. Il backup portabile `.mediflow` e quello pianificato esportano le collezioni cliniche. Dopo il ripristino in una nuova generazione, il medico deve collegare il kit e MediFlow genera una nuova chiave.

- L'agente non acquisisce mai accesso in lettura a `medical.db` né può enumerare l'archivio: vede soltanto il singolo paziente che il medico ha scelto di inviare in quella giornata.
- Il medico può svuotare in un clic tutti i contesti esportati da `Impostazioni · Agenti`.
- Il kit locale usa il contesto in automatico quando il medico apre una visita per lo stesso codice fiscale (senza mai esporre dati di altri pazienti) e consente di generare artefatti clinici anche a visita non aperta (`--da-contesto`).
