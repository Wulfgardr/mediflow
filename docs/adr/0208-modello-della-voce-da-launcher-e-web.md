# ADR 0208: il modello della voce si installa dal launcher e dal Web

Data: 2026-11-29. Stato: **Accepted** (decisione di Leonardo del 29/11/2026).
Riferimenti: WUL-997, WUL-987, [ADR 0204](./0204-servizio-locale-della-voce.md), [ADR 0200](./0200-web-standard-launcher-e-ritiro-app-desktop.md), [ADR 0198](./0198-document-child-platform-boundary.md).

## Contesto

L'ADR 0204 ha portato la voce in un servizio locale, `mediflow-voice`, chiuso in Seatbelt senza rete in uscita e senza scritture, e ha lasciato l'installazione del modello al client GPUI, rinviandola al launcher in un giro successivo. Con il ritiro di GPUI (ADR 0207) il medico non avrebbe più un modo per installare il modello.

Leonardo, 29/11/2026: le operazioni di logistica come questa devono essere fattibili dal launcher e anche dal Web. Ha accettato la forma descritta qui.

## Decisione

1. **Una sola implementazione, fuori dal servizio.** L'installazione è il comando `mediflow-voice install-model` dello stesso programma della voce. Riusa il catalogo fissato e lo scaricamento del motore (`native/local-voice/engine/src/model.rs`): indirizzi con revisione fissata, dimensione e SHA-256 per ogni file, parziali rinominati solo quando tutti sono buoni, nessun file a metà dopo un errore o un annullamento. `install-model plan` dice stato, peso, provenienza e host senza aprire la rete. Il servizio non lo esegue mai e continua a dire soltanto se il modello c'è.
2. **Chi apre la connessione e verso dove.** Il comando lo avvia solo il launcher, dopo aver verificato l'impronta del programma come per il servizio. Gira sotto un profilo Seatbelt suo: uscita di rete solo verso una porta di `localhost`, scrittura solo nella cartella dei modelli e su `/dev/null`, esecuzione solo del programma stesso e di `/usr/bin/curl`, niente LaunchServices né Apple Events. Su quella porta il launcher tiene un proxy CONNECT che apre tunnel soltanto verso la porta 443 degli host dichiarati dal motore (`DOWNLOAD_HOSTS`: `huggingface.co` e la CDN dei suoi redirect, `*.cdn.hf.co`). Seatbelt non filtra le destinazioni per nome né per indirizzo (accetta solo `*` o `localhost`): per questo il vincolo sull'host sta nel proxy e il profilo impedisce di aggirarlo.
3. **Da quale gesto.** Il download parte solo da un gesto esplicito, che dice prima peso e provenienza:
   - nel launcher, il pulsante sulla riga «Registrazione della visita» e l'opzione `--installa-voce` da riga di comando;
   - nel Web, il pulsante nel registratore quando manca il modello e in Impostazioni › Voce locale. La rotta autenticata `/api/local-voice/model` inoltra al launcher tre soli comandi (`read`, `start`, `cancel`) sul canale che già collega launcher e Web. Il server Web non apre connessioni verso internet e non riceve indirizzi: nessun indirizzo è configurabile dal Web.
4. **Che cosa passa.** Solo stato e avanzamento: fase, byte ricevuti e attesi, motivo di un esito non riuscito, peso e host del catalogo. Nessun dato clinico.

## Che cosa resta vietato

- Il servizio `mediflow-voice` resta com'è nell'ADR 0204: `(deny network*)` salvo bind e ingresso su `localhost`, `(deny file-write*)`, `(deny process-fork)`. Non scarica, non scrive, non ha dipendenze di rete.
- `MEDIFLOW_NETWORK_DISABLED` blocca anche l'installazione, come le altre uscite (ADR 0125).
- Il Web non può scegliere file, indirizzi o cartelle: avvia o annulla l'unico catalogo compilato nel programma.

## Conseguenze

- Un programma della voce con il comando nuovo ha un'impronta nuova: `scripts/local-voice-binary.json` si aggiorna con la build CI di questa revisione, come per ogni versione del programma.
- Come arriva il programma della voce lo dice l'emendamento.
- Chi ha già il modello non nota differenze: il comando trova i file buoni e non scarica nulla.

## Emendamento del 29/11/2026: il programma della voce arriva con l'installazione

Stato: **decisione del coordinatore** (29/11/2026), forma concordata con il coordinatore dell'uscita, che la riporta a Leonardo con il prezzo. Sostituisce la proposta precedente di scaricare il programma da un asset di release: per la decisione D5 del contratto 0.9.1 prima del GO non si pubblica nulla, quindi quell'asset non esisterebbe durante collaudi e seduta.

1. **Il prodotto non scarica il programma.** Né il launcher né il Web aprono connessioni per ottenere `mediflow-voice`. L'unica uscita di rete della voce resta quella del modello, descritta sopra.
2. **Il programma sta nel repository.** La 0.9.1 si installa da un checkout Git della revisione, quindi il programma arriva con il checkout: `native/local-voice/bin/darwin-arm64/mediflow-voice`, il file costruito dalla CI (`.github/workflows/local-voice.yml`) e preso dalla run che `scripts/local-voice-binary.json` fissa con dimensione, SHA-256, run, commit di costruzione e impronta dei sorgenti. Prezzo: circa 3 MB nella storia a ogni versione del programma.
3. **Il programma non può restare indietro rispetto ai sorgenti.** `npm run check:local-voice-binary`, in locale e nel job `repository-guards`, fallisce se l'impronta del file differisce dal manifesto, se il manifesto non nomina run, commit e impronta dei sorgenti, se il commit di costruzione non è antenato di HEAD, o se i sorgenti di `native/local-voice` (esclusa la cartella `bin`) sono cambiati da quel commit. La CI registra come commit la testa della PR, non il merge sintetico, e l'impronta dei sorgenti dell'albero effettivamente costruito: un main che cambia i sorgenti dopo la build fa fallire il controllo. Il rimedio è uno solo: ricostruire con la CI e aggiornare manifesto e file insieme.
4. **Esecuzione invariata.** Il launcher legge il file, ne verifica l'impronta e lo esegue da una copia temporanea scritta byte per byte (`stageVerifiedBinary`), senza attributi estesi: una quarantena eventualmente presente sul file del checkout non arriva alla copia eseguita. Il programma ha la sola firma ad-hoc del linker e non è notarizzato.
5. **Se manca o ha un'impronta diversa**, la voce non parte. Sullo schermo del medico (riga del launcher e Impostazioni › Voce locale) compare «La registrazione della visita non è disponibile: reinstalla MediFlow.»; la diagnosi del launcher (`--installa-voce` e log) dice la causa tecnica, «programma assente» oppure «impronta diversa dal manifesto».
6. **Windows e Linux:** la registrazione della visita resta dichiarata assente, come scrive il CHANGELOG.
7. **Reversibile.** Togliere il programma riporta allo stato «programma mancante»; nessun dato clinico dipende da lui.

`scripts/install-local-voice-binary.mjs`, che scaricava il programma da un artefatto CI o da un indirizzo, esce dal repository: il prodotto non scarica il programma e il checkout lo porta già.
