# Collegare una chat desktop

Il server usa Node 24 su una postazione con MediFlow aperto. La ricerca del paziente resta nel Web locale. Claude Desktop e Codex in ChatGPT hanno ciascuno un proprio collegamento. Il medico sceglie quale conversazione riceve i dati.

## Installare il pacchetto

Il pacchetto contiene il server, la carta e un registro con le impronte SHA-256 dei propri file. Non contiene chiavi, credenziali o dati dei pazienti. Vale per una postazione: fissa il percorso di Node 24, la revisione di MediFlow e la directory dell’archivio.

1. **Sul Mac.** Se hai già il pacchetto della versione aperta, usa quello. Altrimenti avvia **MediFlow.command**. Quando vedi i pazienti, fai doppio clic su **Prepara le chat.command** nella stessa cartella. Si apre il Finder. Scegli il passaggio per la tua app e poi crea il mandato.
2. **Claude Desktop.** Apri le impostazioni delle estensioni ed installa il file `mediflow-desktop-<versione>.mcpb`. Autorizza gli strumenti quando Claude lo chiede.
3. **Codex in ChatGPT.** Sul Mac apri **Installa in ChatGPT.command**. Digita **1** e premi Invio. La guida usa il gestore dei plugin di ChatGPT nella cartella Applicazioni. Se premi soltanto Invio annulli l’installazione. Tieni il pacchetto nella stessa cartella.

   Se usi Codex da terminale, puoi installare lo stesso plugin con questi comandi.

   ```text
   codex plugin marketplace add /percorso/nuova-cartella/codex
   codex plugin add mediflow-desktop@mediflow-desktop-local
   ```

4. In MediFlow apri **Impostazioni → Assistenti collegati → Nuovo mandato**. Scegli **Claude Desktop** o **Codex in ChatGPT**. Verifica fornitore e durata, autorizza gli invii che confermerai e crea il mandato con il PIN.
5. Sul Mac dell’archivio apri **Collega Claude Desktop.command** o **Collega Codex in ChatGPT.command** nella cartella del pacchetto. Scrivi il numero di porta mostrato da MediFlow e premi Invio. Se hai già collegato la stessa app, la guida ti chiede se vuoi sostituire il collegamento. Lascia vuoto per annullare.
6. In **Richieste di abbinamento** scegli **Aggiorna richieste**. Approva solo se app e codice coincidono con quelli della guida. Il codice di abbinamento resta sul Mac. Non copiarlo nella chat.
7. Apri una nuova conversazione. Prima del collegamento e dopo una revoca, la chat vede soltanto **Apri in MediFlow**.

### Se il Finder non si apre

La preparazione controlla che la versione aperta e la cartella dell’archivio corrispondano. Se usi più copie di MediFlow, avvia entrambe le guide dalla stessa cartella. Per un archivio configurato a mano usa il metodo da terminale indicando il percorso della cartella.

Il doppio clic riapre lo stesso pacchetto se i file sono intatti. Se un file manca o è cambiato, sposta la cartella indicata nel messaggio e ripeti la preparazione. Il comando non sostituisce la copia precedente, non installa estensioni e non concede accesso alle schede.

### Dal terminale

Costruisci MediFlow da una revisione registrata, senza modifiche in sospeso (`npm run build`). Poi crea il pacchetto in una cartella nuova, indicando la directory fisica dell’archivio:

```text
node scripts/package-desktop-chat.mjs crea /percorso/nuova-cartella /percorso/archivio
```

Il comando stampa versione, revisione, impronta e i percorsi di ciò che ha creato.

Per chiedere l’abbinamento dal terminale puoi usare lo stesso pacchetto. Inserisci il numero di porta al posto di `PORTA`. Per Codex in ChatGPT sostituisci `claude_desktop` con `chatgpt_codex_local`.

```text
node /percorso/nuova-cartella/codex/plugins/mediflow-desktop/server/launch.mjs collega claude_desktop http://127.0.0.1:PORTA
```

Ogni app ha un solo collegamento. Un nuovo `collega` sostituisce il precedente. Le credenziali stanno in una directory privata della postazione, distinta per app e per impronta del pacchetto. Puoi indicarne un’altra con `MEDIFLOW_DESKTOP_CREDENTIALS`.

Per controllare ciò che è installato confronta versione, revisione ed impronta con quelle stampate alla creazione:

```text
node scripts/package-desktop-chat.mjs verifica /percorso/dell-estensione-installata
```

Se un file del pacchetto installato è cambiato, il server non parte.

## Aggiornare, revocare, rimuovere

Per aggiornare crea un nuovo pacchetto da una nuova build ed installalo al posto del precedente. L’impronta cambia: il collegamento ed i consensi di prima non valgono più e va chiesto un nuovo collegamento. Il pacchetto installato non segue la cartella di sviluppo.

Per revocare, in **Impostazioni → Assistenti collegati** revoca l’accesso dell’app. La chat torna alla sola navigazione. I dati già letti dalla conversazione restano presso il fornitore.

Per rimuovere, disinstalla l’estensione o il plugin dall’app ed elimina le credenziali locali:

```text
node /percorso/nuova-cartella/codex/plugins/mediflow-desktop/server/launch.mjs scollega claude_desktop
```

## Dal checkout di sviluppo

Per provare una modifica senza pacchetto, chiedi il collegamento con `node scripts/desktop-chat-mcp-stdio.mjs collega claude_desktop http://127.0.0.1:PORTA`. Nella configurazione MCP dell’app indica il percorso assoluto di Node 24 e, come argomenti distinti, quello di `scripts/desktop-chat-mcp-stdio.mjs`, `stdio` ed il nome dell’host. Il collegamento vale per l’impronta dei file del trasporto presenti in quel momento. Per **Apri in MediFlow** configura `MEDIFLOW_DATA_DIR` con la directory fisica dell’archivio e `MEDIFLOW_PLUGIN_EXPECTED_REVISION` con la revisione del launcher installato.

## La carta nella conversazione

Nelle app che mostrano le viste MCP, ogni risposta di MediFlow compare anche come carta. Dopo una richiesta la carta mostra il codice da incollare nella scheda. Dopo la lettura elenca i fatti autorizzati con codici, valori e giorni relativi. Per ogni fatto scegli la sezione della nota, oppure lo isoli come digressione, altra persona, interruzione o telefonata. **Aggiorna la bozza** salva la disposizione. **Deposita in Da decidere** chiude la visita: la scheda cambia soltanto quando decidi lì.

La carta riceve gli stessi dati autorizzati che riceve la chat e non contatta la rete. Nomi di farmaci e diagnosi restano in MediFlow. Dopo cinque minuti senza gesti, a richiesta annullata, a vista chiusa o quando MediFlow rifiuta un’operazione, la carta toglie i fatti dallo schermo. Se revochi il rilascio nel Web, MediFlow rifiuta il deposito chiesto dalla carta.

## Richiedere i dati e depositare una visita

Chiedi in chat una sezione della scheda, per esempio «Mostrami le terapie con MediFlow». Scegli il paziente in MediFlow. In **Azioni → Collega questa chat** incolla il codice della richiesta entro 60 secondi. Per un documento seleziona anche l’allegato locale.

La scheda mostra il destinatario, i dati scelti e quanti giorni sono passati dalla visita. Puoi aprire **Dati esatti inviati alla chat** per vedere il contenuto completo. Hai 30 secondi per autorizzarlo. Riporta il codice di consegna nella stessa conversazione e lascia la scheda aperta. Il codice serve per una sola lettura.

La storia comprende diagnosi, terapie, controlli e misure rappresentabili. Una pagina considera fino a 99 elementi della fonte. Una proiezione parziale indica che ci sono altri elementi o che parte della fonte richiede lettura nel Web. Per i documenti la chat riceve un riferimento alla revisione scelta e l’indicazione di copertura parziale. Testo, immagini ed OCR restano nella scheda.

Puoi raccogliere o correggere fatti codificati nella conversazione. Chiedi la revisione della visita e seleziona nel Web i singoli fatti che hai verificato per quel paziente. Telefonate, interruzioni, altre persone e digressioni hanno una categoria separata. Puoi spostare i fatti ammessi tra anamnesi, reperti, valutazione e piano oppure scartarli. Per autorizzare valori nuovi o corretti richiedi una nuova anteprima nella stessa chat. Se cambi la registrazione o la revisione, richiedi una nuova anteprima.

Se hai [registrato o trascritto una visita nella scheda](./visita-a-voce.md), rivedi il testo e scegli **Prepara per la chat**. Per un file audio indica prima la data e l’ora della visita. Nella chat chiedi «Apri la visita registrata con MediFlow». Incolla il codice nel riquadro **Collega questa chat** sotto il testo.

MediFlow cerca sul Mac i farmaci della scheda con dose ed unità di misura e le sei misure ammesse. Se hai corretto una dose a voce, considera l’ultima pronunciata. Verifica i dati proposti e seleziona quelli da inviare. Se una parte della visita rimane fuori dalla selezione, la chat riceve una lettura parziale.

Se correggi il testo o la data, ripeti la preparazione e verifica la nuova anteprima. Il codice precedente non è più valido. La chiusura non ritira dalla chat i dati che ha già letto. Restano sul Mac l’audio, il nome del file, la trascrizione, la data e l’ora esatte. Con **Porta nella nota** puoi usare il testo direttamente in MediFlow.

Quando la chat deposita la proposta, MediFlow cifra la nota e la mette in **Da decidere**. Dal menu della scheda puoi scegliere **Rivedi la proposta**. Se stai ancora correggendo una trascrizione, completa prima il lavoro nella nota.

Per il deposito serve una scheda attiva con codice fiscale valido. La chat perde l’accesso se chiudi il pannello o il collegamento, blocchi MediFlow, cambi paziente o revochi il mandato.

## Proporre terapia, controllo e diagnosi

Dopo la lettura la chat può depositare con un solo invio la nota di visita e fino a 16 proposte. Una terapia nuova indica il codice ATC del catalogo locale, la dose e l’unità. Un nuovo controllo indica fra quanti giorni cade, al massimo 365. Una diagnosi indica il codice ICD-11 del catalogo locale. Nessun campo accetta testo libero. Ogni proposta può citare i fatti letti che la sostengono. Senza fatti citati MediFlow la presenta come ipotesi del modello. Un fatto attribuito ad un’altra persona, ad un’interruzione o ad una telefonata non può sostenere una proposta.

MediFlow verifica i riferimenti sulla richiesta autorizzata, ricava in locale il nome del farmaco e la descrizione della diagnosi, cifra le voci e le mette in **Da decidere** nella stessa visita. La chat riceve la ricevuta del deposito con il numero di voci. Un invio non valido viene rifiutato per intero. Lo stesso invio ripetuto restituisce la stessa ricevuta e non crea una seconda visita. Dopo il deposito la richiesta è chiusa: per altre proposte serve una nuova anteprima.

In **Da decidere** ogni proposta mostra l’origine: **Dai fatti in scheda**, con i fatti citati, oppure **Ipotesi del modello**. **Tieni** porta la voce in scheda, **Correggi** la porta con i valori del medico, **Scarta** non scrive nulla. Le ipotesi del modello si decidono una per una: finché ne resta una, **Applica la visita** e l’applicazione di tutte le visite restano ferme. Fino al gesto del medico la scheda resta invariata. La terapia proposta parte da oggi con dose e unità: la posologia completa si scrive con **Correggi**. Il controllo proposto si chiama «Controllo», resta in attesa alla data indicata e riporta l’origine nelle note. La sospensione di una terapia, il cambio di stato di un controllo esistente, la prescrizione di una prestazione e la sua trasmissione si fanno dalla scheda.

Il testo scritto o dettato direttamente nella chat viene ricevuto dal fornitore prima di qualsiasi intervento di MediFlow. Per tenere riservati nomi, ricerca e testo originale, inseriscili nella scheda locale. Anche fatti clinici pseudonimizzati possono rendere riconoscibile un caso. [Confine dei dati nell’ADR 0209](./adr/0209-chat-desktop-e-proiezione-clinica.md)
