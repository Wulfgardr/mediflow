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
- Il binario della voce si installa ancora solo da riga di comando (`scripts/install-local-voice-binary.mjs`). Come arriva con l'installazione lo dice l'emendamento.
- Chi ha già il modello non nota differenze: il comando trova i file buoni e non scarica nulla.

## Emendamento del 29/11/2026: il programma della voce arriva con l'installazione

Stato: **decisione del coordinatore** (29/11/2026). Sostituisce la proposta precedente di scaricare il programma da un asset di release: per la decisione D5 del contratto 0.9.1 prima del GO non si pubblica nulla, quindi quell'asset non esisterebbe durante collaudi e seduta.

1. **Il prodotto non scarica il programma.** Né il launcher né il Web aprono connessioni per ottenere `mediflow-voice`. L'unica uscita di rete della voce resta quella del modello, descritta sopra.
2. **Il programma arriva con l'installazione per macOS.** È quello costruito dalla CI (`.github/workflows/local-voice.yml`) e fissato in `scripts/local-voice-binary.json` con dimensione e SHA-256. Il launcher lo esegue solo se l'impronta coincide, come oggi.
3. **Se manca o ha un'impronta diversa**, launcher e Web lo dicono e indicano di reinstallare MediFlow; non offrono altri rimedi e non avviano la voce.
4. **Windows e Linux:** la registrazione della visita resta dichiarata assente, come scrive il CHANGELOG.
5. **Reversibile.** Togliere il programma riporta allo stato «programma mancante»; nessun dato clinico dipende da lui.

Punto aperto: oggi la 0.9.1 si installa da un checkout Git della revisione, costruito in locale dal launcher, e `native/local-voice/target` è escluso da Git. Il veicolo con cui il programma entra nell'installazione va scelto prima del workflow.
