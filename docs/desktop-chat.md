# Collegare una chat desktop

Il server usa Node 24 su una postazione con MediFlow aperto. La ricerca del paziente resta nel Web locale. Claude Desktop e Codex in ChatGPT hanno ciascuno un proprio collegamento. Il medico sceglie quale conversazione riceve i dati.

## Primo collegamento

1. Nel terminale esegui il comando seguente dalla cartella del progetto. Sostituisci `PORTA` con quella del Web locale. Per Codex in ChatGPT usa `chatgpt_codex_local` al posto di `claude_desktop`.

   ```text
   node scripts/desktop-chat-mcp-stdio.mjs collega claude_desktop http://127.0.0.1:PORTA
   ```

2. In **Impostazioni → Agenti** prepara il mandato per il fornitore scelto. Abilita la chat corrispondente, l’apertura della visita, il deposito delle note, le proposte di terapie, diagnosi e controlli e la chiusura della visita. Autorizza il passaggio al fornitore. Aggiorna le richieste, confronta il codice con quello del terminale ed approva il collegamento.
3. Nella configurazione MCP locale dell’app indica come comando il percorso assoluto di Node 24. Inserisci come argomenti distinti il percorso assoluto di `scripts/desktop-chat-mcp-stdio.mjs`, `stdio`, il nome dell’host, l’origine loopback ed il `requestId` restituito dal comando. La directory privata delle credenziali dipende dalla postazione. Puoi indicarne una con `MEDIFLOW_DESKTOP_CREDENTIALS`. Il collegamento vale per l’impronta dei file del trasporto presenti al pairing.
4. Per usare anche **Apri in MediFlow**, configura `MEDIFLOW_DATA_DIR` con la directory fisica dell’archivio e `MEDIFLOW_PLUGIN_EXPECTED_REVISION` con la revisione del launcher installato. L’intento apre la vista tramite il launcher locale.

## Richiedere i dati e depositare una visita

Chiedi in chat una sezione della scheda e copia il codice. In MediFlow scegli il paziente, apri **Azioni → Collega questa chat** ed incolla il codice. Per un documento seleziona anche l’allegato locale. La scheda mostra i fatti, i giorni relativi ad oggi, il destinatario ed i byte esatti da autorizzare. Hai 30 secondi per confermare. Porta il codice di consegna nella conversazione scelta e lascia la scheda aperta. Il codice serve per una sola lettura.

La storia comprende diagnosi, terapie, controlli e misure rappresentabili. Una pagina considera fino a 99 elementi della fonte. Una proiezione parziale indica che ci sono altri elementi o che parte della fonte richiede lettura nel Web. Per i documenti la chat riceve un riferimento alla revisione scelta e l’indicazione di copertura parziale. Testo, immagini ed OCR restano nella scheda.

Puoi raccogliere o correggere fatti codificati nella conversazione. Chiedi la revisione della visita e seleziona nel Web i singoli fatti che hai verificato per quel paziente. Telefonate, interruzioni, altre persone e digressioni hanno una categoria separata. Il medico può spostare i fatti ammessi tra anamnesi, reperti, valutazione e piano oppure scartarli. Per autorizzare valori nuovi o corretti richiedi una nuova anteprima nella stessa chat. Il ritorno dei riferimenti vale soltanto per la fonte e la revisione autorizzate.

Per una visita registrata nella scheda, termina la registrazione, rivedi il testo e scegli **Prepara per la chat**. Nella chat chiedi la visita registrata e incolla il codice nel riquadro **Collega questa chat** sotto il testo. MediFlow ricava in locale i farmaci della scheda con dose e unità e le sei misure ammesse; se la dose è corretta a voce vale l’ultima pronunciata. Seleziona i fatti che hai verificato. Le frasi senza un fatto rappresentabile restano nella scheda e rendono parziale la copertura. Una correzione del testo ritira il rilascio. Il testo in diretta, l’audio e il testo rivisto non escono. **Porta nella nota** chiude la registrazione senza inviare nulla alla chat.

Alla chiusura, MediFlow cifra la nota e la mette in **Da decidere** per la revisione del medico. Il deposito usa una scheda attiva con codice fiscale valido, come previsto dall’attuale revisione delle cassette. La chiusura del pannello o del collegamento, il blocco del Web, il cambio di selezione e la revoca del mandato ritirano il rilascio corrente.

## Proporre terapia, controllo e diagnosi

Dopo la lettura la chat può depositare con un solo invio la nota di visita e fino a 16 proposte. Una terapia nuova indica il codice ATC del catalogo locale, la dose e l’unità. Un nuovo controllo indica fra quanti giorni cade, al massimo 365. Una diagnosi indica il codice ICD-11 del catalogo locale. Nessun campo accetta testo libero. Ogni proposta può citare i fatti letti che la sostengono. Senza fatti citati MediFlow la presenta come ipotesi del modello. Un fatto attribuito ad un’altra persona, ad un’interruzione o ad una telefonata non può sostenere una proposta.

MediFlow verifica i riferimenti sulla richiesta autorizzata, ricava in locale il nome del farmaco e la descrizione della diagnosi, cifra le voci e le mette in **Da decidere** nella stessa visita. La chat riceve la ricevuta del deposito con il numero di voci. Un invio non valido viene rifiutato per intero. Lo stesso invio ripetuto restituisce la stessa ricevuta e non crea una seconda visita. Dopo il deposito la richiesta è chiusa: per altre proposte serve una nuova anteprima.

In **Da decidere** ogni proposta mostra l’origine: **Dai fatti in scheda**, con i fatti citati, oppure **Ipotesi del modello**. **Tieni** porta la voce in scheda, **Correggi** la porta con i valori del medico, **Scarta** non scrive nulla. Le ipotesi del modello si decidono una per una: finché ne resta una, **Applica la visita** e l’applicazione di tutte le visite restano ferme. Fino al gesto del medico la scheda resta invariata. La terapia proposta parte da oggi con dose e unità: la posologia completa si scrive con **Correggi**. Il controllo proposto si chiama «Controllo», resta in attesa alla data indicata e riporta l’origine nelle note. La sospensione di una terapia, il cambio di stato di un controllo esistente, la prescrizione di una prestazione e la sua trasmissione si fanno dalla scheda.

Il testo scritto o dettato direttamente nella chat viene ricevuto dal fornitore prima di qualsiasi intervento di MediFlow. Per tenere riservati nomi, ricerca e testo originale, inseriscili nella scheda locale. Anche fatti clinici pseudonimizzati possono rendere riconoscibile un caso. [Confine dei dati nell’ADR 0209](./adr/0209-chat-desktop-e-proiezione-clinica.md)
