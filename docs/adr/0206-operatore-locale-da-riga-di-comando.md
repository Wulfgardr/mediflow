# ADR 0206: operatore locale da riga di comando

Data: 2026-11-28. Stato: **Accepted** (richiesta di Leonardo del 27 e 28/11/2026).
Riferimenti: WUL-978, [ADR 0190](./0190-mandato-agenti-e-cassetta-della-visita.md), [ADR 0199](./0199-web-session-client-proof.md), [ADR 0205](./0205-documenti-dal-fascicolo.md).

## Contesto

Il medico che sviluppa e usa MediFlow sulla propria postazione affida agli agenti lavori lunghi: importare un arretrato di documenti, creare le schede dei pazienti mancanti, ripetere un lotto dopo una correzione. Finora ogni passo passava dall'interfaccia Web: un agente doveva guidare Chrome, chiedere al medico di digitare il PIN nella pagina e aspettare che MediFlow fosse aperto e sbloccato dal launcher. Un lotto restava fermo per ore in attesa di un gesto, anche quando il medico non era al computer.

Il mandato degli agenti (ADR 0190) non basta: deposita cassette cifrate ma non legge l'archivio, non crea schede e non applica fatti. È giusto così per un agente qualunque; non serve al proprietario che lavora sul proprio archivio.

## Decisione

1. **Un client Web senza browser.** `scripts/mediflow-operatore.mjs` costruisce ed esegue `tools/operatore/`. L'operatore carica in Node gli stessi moduli che girano nel browser (`lib/db`, `lib/security/client-auth-api`, `lib/document-dossier-session`, `lib/dossier-batch-patient-client`) sopra un ambiente minimo: finestra con eventi, `location` sull'origine loopback, storage e `fetch` same-origin con i cookie della sessione. Non ci sono rotte nuove né permessi nuovi sul server: l'operatore fa le stesse richieste della scheda Web, con la stessa prova del client (ADR 0199), la stessa generazione d'archivio e gli stessi writer.

2. **Le credenziali del medico, nel Portachiavi.** La passphrase (o il PIN di accesso, negli archivi non ancora migrati) e il PIN di conferma stanno nel Portachiavi di macOS dell'utente, servizio `it.mediflow.operatore`, mai in file, variabili d'ambiente, argomenti di processo, log o chat. `configura` li legge dallo standard input, prova l'accesso e solo allora li salva. Con la passphrase la chiave maestra si apre in memoria nel processo dell'operatore, come nella scheda Web, e il server riceve solo il verificatore. Il PIN di conferma serve ai passaggi che nell'interfaccia lo chiedono, per esempio la conferma di un lotto di schede nuove.

3. **Acceso finché il medico non lo spegne.** Non c'è scadenza: l'operatore lavora anche con lo schermo bloccato. Lo spengono `spegni` (rimuove le credenziali), un cambio di passphrase o di PIN (le credenziali salvate non aprono più) e un accesso rifiutato: in quel caso l'operatore scrive `credenziali-rifiutate` nella sua cartella di stato e non riprova finché il medico non ripete `configura`, così non consuma i tentativi e non blocca l'account.

4. **Stesse regole dell'interfaccia.** L'operatore crea un lotto di schede con il PIN di conferma, ma è il server a rifiutare le righe senza nome, con codice fiscale non valido, con data di nascita assente o diversa da quella del codice fiscale, con identità mista o doppia. Per il collegamento automatico ogni originale da acquisire deve indicare esplicitamente lo stesso codice fiscale paziente della scheda. Per creare una scheda, nome, cognome e data di nascita devono trovare riscontro nel PDF selezionato. I gruppi di attribuzione incerta restano da confermare nel Dossier Web. Per impostazione predefinita applica le sole acquisizioni deterministiche dell’ADR 0212. Anche quando trova il riscontro testuale, conserva le proposte preparate in «Da decidere» finché il chiamante non sceglie `--applica-verificate` sugli originali riletti. Per le terapie, il Dossier può accettare farmaco e posologia. La data proposta resta separata anche al reimport. Il medico inserisce a mano la data di inizio in revisione, salva e applica la terapia alla scheda. Fino a quel momento la terapia resta nel Dossier (WUL-896). La dichiarazione «Ho letto le sintesi» resta del medico. Non decide le voci di «Da decidere». Il client rifiuta, prima di chiamare il server, ogni richiesta che colleghi, scolleghi o modifichi agenti (salvo il rinnovo allo sblocco), usi il canale degli agenti, cambi credenziali, blocchi le schede, ripristini, migri, ripari o cancelli (`gestoRiservato` in `tools/operatore/ambiente.ts`).

5. **Riconoscibile nell'audit.** Ogni richiesta dell'operatore porta `x-request-id` con prefisso `mfop-<esecuzione>`; le righe d'audit che registrano l'identificativo di richiesta, a cominciare da `auth.login.succeeded`, lo conservano. L'esito per scheda va in una ricevuta locale (`--ricevuta`, permessi 0600) con le sole ultime quattro cifre del codice fiscale; per il Dossier lo standard output porta conteggi, revisione e generazione.

6. **Avvio senza launcher.** `avvia` (o `--avvia` prima di un comando) esegue lo stesso comando non interattivo del launcher, `scripts/mediflow.mjs --scelta web --senza-browser`, solo se MediFlow non risponde già. Non riavvia né arresta un MediFlow in uso: se risponde, non avvia nulla.

7. **Agenti rinnovati.** Solo `configura` e `accedi` confermano il ticket di rinnovo per 24 ore (ADR 0190). Le letture e le importazioni lasciano invariati i mandati.

## Uso

```sh
printf '{"segreto":"…","pin":"…"}' | node scripts/mediflow-operatore.mjs configura
node scripts/mediflow-operatore.mjs stato
node scripts/mediflow-operatore.mjs dossier --lotto --applica-verificate --cartella <cartella> --estrazione <estrazione-preparata.json> --ricevuta <ricevuta.json>
node scripts/mediflow-operatore.mjs spegni
```

`--url` sceglie un MediFlow su un'altra porta del loopback; `--credenziali-stdin` sostituisce il Portachiavi (prove e sistemi senza Portachiavi).

## Conseguenze

- La protezione dell'archivio mentre l'operatore è acceso coincide con quella dell'utente macOS: un processo dello stesso utente può leggere le credenziali dal Portachiavi. È la stessa frontiera che [SECURITY.md](../../SECURITY.md) lascia fuori dal perimetro (sistema operativo compromesso o sessione sbloccata). Un altro account dello stesso computer (T3) non le legge.
- Nessuna modifica del server: il confine delle rotte Web, il roster delle scritture cliniche e l'audit restano quelli di oggi. Un cambio di quelle rotte vale anche per l'operatore, perché usa lo stesso codice client.
- Prova: `e2e/operatore-locale.spec.ts` su un runtime isolato con dati sintetici crea due schede da un lotto con un solo PIN preso dalle credenziali, riconosce gli originali, applica il verificato, non duplica alla seconda esecuzione, marca l'audit e si ferma dopo un accesso rifiutato. `tools/operatore/operatore.test.ts` prova loopback, cookie e intestazioni, il rifiuto dei gesti riservati senza alcuna richiesta al server e l'avvio che non tocca un MediFlow già attivo.
- Restano fuori da questa prima consegna il backup cifrato dall'operatore e la lettura di una singola scheda: si aggiungono come comandi sullo stesso client quando servono.

## Una sola anagrafica

Con l’operatore configurato, `mediflow-operatore anagrafica` riceve dallo standard input un oggetto JSON con i campi `nome`, `cognome`, `cf`, `nascita` (AAAA-MM-GG) e `fonti`. Ogni fonte indica `portale` (FSE o SGDT), `riferimento` (struttura e referto oppure sezione e progetto), `data` della fonte, `consultazione` (entrambe AAAA-MM-GG) e `lettura` (estratto, scheda o testo integrale). Almeno una fonte è obbligatoria. Le note cifrate indicano la provenienza e chiariscono che questo inserimento non allega documenti. La rilettura controlla anche il testo delle note. Verifica la corrispondenza nella sessione locale. Solo `anagrafica --crea` inserisce una scheda assente con il percorso della compilazione manuale. Non modifica schede esistenti e non importa dati clinici. La verifica e la rilettura usano la sede dell’anteprima. La scrittura usa il contesto `fixed-preview-v1`. Se la sede cambia durante la verifica, il comando si ferma.

Con `--credenziali-stdin` sono ammessi solo `paziente` e `segreto` (passphrase o PIN di accesso). Come nella compilazione manuale, la singola scheda non richiede il PIN di conferma dei lotti. Il comando rifiuta il campo `pin` prima dell’accesso.

Usare dati già verificati sulla fonte. Il controllo del codice fiscale, delle lettere di nome e cognome e della data non dimostra l’identità né distingue il secolo. Se il nome ufficiale ha una codifica particolare, verificare nel Web. Il comando restituisce solo l’esito. Per «da verificare» controllare la scheda nel Web. Per «incerta» ripetere prima la verifica senza `--crea`. Il comando restituisce «creata» solo dopo aver riletto la stessa scheda.

## Completare i recapiti di una scheda esistente

Il comando `recapiti` legge da stdin nome, cognome, cf e nascita come `anagrafica`. Richiede anche `sha256` dell’originale, `telefono` (da 5 a 15 cifre, con eventuale + iniziale), `indirizzo` e `caregiver`. Con `--credenziali-stdin` racchiudere i dati in `paziente` e aggiungere solo `segreto`.

Il Dossier deve contenere un unico passaggio accettato e scritto nel Diario per quei recapiti. Per compilare i campi vuoti il testo verificato deve riportare per intero `Telefono personale: … | Residenza: … | Caregiver: …` in questo ordine. Il comando controlla i byte dell’originale, il codice fiscale della persona e il collegamento alla voce del Diario. Se i tre valori sono già in scheda, il comando può confrontarli anche con tre frasi che riportino nell’ordine indirizzo, telefono e caregiver. L’esito `invariato` con `riscontro` uguale a `testo libero` conferma solo la corrispondenza testuale. Se il documento chiede di ricontrollare un numero, l’indicazione resta valida.

L’anteprima elenca i campi vuoti. Ripetere la richiesta aggiungendo `conferma` con il valore restituito. La conferma vale per quella sede, versione della scheda, fonte e modifica. Un campo già uguale resta intatto. Un valore diverso blocca tutti i campi. Dopo l’unico aggiornamento il comando rilegge scheda e fonte. Se restituisce «incerto», controllare la scheda prima di riprovare.

## Riconciliare una scheda

Per tutte le schede il Dossier confronta ogni dato con le righe già presenti e con le altre fonti. Cerca sia il codice sia la descrizione, tenendo conto delle date per misure, scale, prescrizioni e ausili. Per i farmaci confronta anche principio attivo, codici, posologia, stato e date. Una corrispondenza non cancella le differenze trovate in un’altra riga. Le differenze restano da decidere.

Dopo l’acquisizione, `mediflow-operatore riconcilia` riceve da stdin `nome`, `cognome`, `cf`, `nascita`, `sha256` e una delle richieste seguenti. Usa gli stessi controlli di identità, sede, originale e conferma di `recapiti`. Non crea schede. L’anteprima indica i campi e restituisce `conferma`. Per applicarla, ripetere la stessa richiesta aggiungendo quel valore. Una conferma scaduta o una discordanza ferma l’operazione. Dopo un esito incerto, rileggere la scheda.

- `riepilogo: true` mostra, per ciascuna categoria della fonte, quanti dati accettati risultano presenti, nuovi, duplicati o discordanti. Per l’intera scheda conta le righe, le diagnosi senza codice o sistema, i farmaci senza ATC, i parametri senza codice e gli ausili senza ISO. Indica le terapie da verificare, le revisioni aperte della fonte e i documenti illeggibili. Legge soltanto, rifiuta la conferma e non restituisce identificativi o contenuti clinici.
- `diagnosi` è una lista di oggetti con `descrizione`, `codice` e `titolo`. Per ogni descrizione occorre una sola diagnosi documentata, accettata e già registrata con la stessa data. Il codice e il titolo in inglese devono coincidere con il catalogo ICD‑11 MMS incorporato. Il catalogo verifica l’esistenza del codice. La scelta del significato clinico spetta a chi prepara la richiesta. L’operatore conserva descrizioni e date, compila soltanto codici vuoti e rilegge l’intera lista dopo l’unico aggiornamento.
- `terapia` è un oggetto con `farmaco`, `posologia`, `fonte`, `principio` e `atc`. Permette di trascrivere una ricognizione già documentata nel Diario. Il passaggio di anamnesi accettato deve contenere esattamente `Assunzione da verificare. {farmaco}, {posologia}. {fonte} {principio} (ATC {atc}).` Il codice ATC è trascritto dalla fonte, la provenienza e il giorno della ricognizione restano nella motivazione. Una terapia già presente con dati discordanti richiede il controllo del medico. La nuova riga compare solo tra quelle da verificare, senza date di inizio o fine e senza conferma di assunzione. La decisione sulla terapia attiva e la revisione delle proposte del Dossier restano al medico.

Al salvataggio, la stessa transazione controlla la sede, la versione della scheda e l’identità e la revisione del documento. Per i recapiti e i farmaci controlla anche la voce del Diario. Per i farmaci confronta inoltre gli identificativi e le versioni di tutte le terapie non eliminate. Una variazione interrompe la scrittura. La nuova terapia mantiene il collegamento alla voce da cui proviene.

## Verifica per documento

Per una richiesta individuale `dossier` esige nome, cognome, codice fiscale e nascita su stdin. Confronta il codice dichiarato con le fonti e l’identità con la proposta o la scheda prima di scrivere. Per una cartella di più persone serve la scelta esplicita `--lotto`.

La ricevuta e `documenti` usano lo stesso calcolo. La verifica dell’originale richiede la conservazione attuale e una nuova lettura dei byte con la stessa impronta. La revisione richiede inoltre il registro delle acquisizioni, la copertura del Dossier e l’assenza di scritture pendenti. L’operatore conta per impronta le nuove acquisizioni deterministiche e gli esiti applicati nella richiesta. Un blocco o una scrittura incerta dà un codice di uscita distinto anche se altri gruppi sono riusciti. Le forme di ingresso e i codici sono in `tools/operatore/uso.txt`.

## Lettura della scheda e registro delle operazioni

Il comando `scheda` usa l’accesso Web del medico, verifica la sede e rilegge identità e versione prima di restituire i dati sul solo standard output. Il formato di esportazione agli agenti limita il numero di voci ed esclude prescrizioni e ausili. Per questo il comando legge direttamente le collezioni della scheda. I dati sull’invalidità provengono dalle voci identificate come tali dal Dossier.

Il riferimento facoltativo `--rif` collega le operazioni di una richiesta. La rotta amministrativa di audit registra solo comandi ammessi, esiti numerici, conteggi prestabiliti e impronte SHA-256 per le operazioni sulle fonti. I valori clinici restano fuori dal registro. Senza sessione o senza conferma del server, il client conserva l’evento nella cartella di stato con permessi 0600. Il comando `registro` distingue le due provenienze. Un arresto del processo fra la scrittura e l’invio dell’esito può lasciare solo l’audit della scrittura clinica.

Lo stato riporta le pagine allocate da SQLite in byte, il numero e il peso degli allegati, il risultato di `integrity_check` e la data del backup programmato disponibile. Il limite di 64 MiB si applica alla riga serializzata. Se viene superato, il backup si ferma e richiede un backup completo di recupero.
