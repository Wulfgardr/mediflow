# ADR 0216. Provenienza di diagnosi e allergie

Data: 2026-12-22

Stato: **Proposta**

## Decisione

Lo schema SQLite resta alla versione 20. Ogni diagnosi e allergia può contenere nel JSON cifrato un oggetto `attestation`. Una voce senza oggetto resta senza etichetta. Nessuna migrazione ricostruisce provenienze.

- **Con riscontro** (`documented`) richiede un documento che afferma il fatto sul paziente. La citazione letterale e l’identificativo dell’allegato conservato stanno in `evidence.quote` e `evidence.attachmentId`. Il testo dettato in visita non vale come riscontro. Se il documento conferma un racconto, si conserva anche chi ha parlato.
- **Riferito** (`reported`) indica chi attesta il fatto. Il campo facoltativo `by` distingue paziente (`patient`), familiare o assistente (`caregiver`) e medico (`clinician`). Una diagnosi posta in visita dal medico senza dubbi ha `by: clinician` e si legge «Valutazione del medico». Così si distingue la sua valutazione diretta dalla conferma documentale senza suggerire incertezza.
- **Da accertare** (`to_verify`) prevale sul documento. La voce resta fuori dalla conferma collettiva finché il medico sceglie come registrarla: Da accertare oppure Valutazione del medico, che non porta con sé la citazione del dubbio. Una negazione certa o un fatto di un’altra persona non autorizzano una voce, neppure per dichiarare assenti le allergie. Se la frase contiene una negazione che forse riguarda altro, la voce si ferma ma il medico può correggerla e registrarla. Una citazione ripetuta con lo stesso significato vale una volta sola.

La scelta del medico può ridurre la certezza. Per attribuire un riscontro occorre conservare la fonte. Cambiare descrizione o sostanza, o sostituire un codice con un altro, rimuove l’attestazione precedente. Aggiungere un codice a una voce che non lo aveva la conserva, perché il fatto è lo stesso. Modificare il telefono non coinvolge le liste. L’app aggiornata conserva le proprietà sconosciute delle diagnosi rimaste nella lista. Un’app precedente può cancellare l’etichetta riscrivendo la lista. La perdita lascia la voce senza etichetta e non la rende accertata.

Le terapie usano lo stato e i campi di segnalazione esistenti. Uno stato non verificato prevale sulla fonte. Una segnalazione datata da documento dà Con riscontro, una da persona dà Riferito. In FHIR una segnalazione senza inizio usa dateAsserted e omette effectivePeriod. Le diagnosi riferite da paziente o familiare e quelle da accertare hanno verificationStatus unconfirmed. Per quelle valutate dal medico il campo si omette. Il contesto v2 degli agenti aggiunge la sola etichetta facoltativa, senza citazione.

## Contratto del deposito

Nel vettore facts della fonte PDF il kit può aggiungere `{"kind":"allergy","values":{"substance":"Penicillina","reaction":"Orticaria","severity":"moderate"},"quote":"Riferisce allergia alla Penicillina con Orticaria moderata"}`. Sostanza e citazione letterale di 12–600 caratteri sono obbligatorie. Reazione e gravità (mild, moderate, severe) sono facoltative. La gravità deve essere esplicita nella citazione (lieve, moderata, grave). Lo stesso nome di sostanza, ignorando maiuscole e spazi ripetuti, non crea una seconda allergia.

Il mandato distingue visita.proponi.allergia e visita.proponi.controllo. Il client conserva nel piano e nella ricevuta skipped, con tipo, posizione nel piano e operazione mancante. CLI e MCP riportano la stessa ricevuta. Il rinnovo non aggiunge questi permessi a un agente già collegato: il medico li autorizza con il PIN secondo l’[ADR 0190](0190-mandato-agenti-e-cassetta-della-visita.md#permessi-aggiunti-dopo-il-collegamento). Le estrazioni precedenti continuano a funzionare. Il client precedente può depositare i tipi che conosce sul server aggiornato e rifiuta un’estrazione contenente il tipo nuovo. Il deposito non registra fatti in scheda.

Si estende la [conferma delle voci chiare](0215-conferma-delle-voci-chiare.md). L’allegato di un riscontro deve essere già applicato o incluso nella stessa transazione. Il comando di conferma nativa resta integrale.
