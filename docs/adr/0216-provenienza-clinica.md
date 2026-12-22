# ADR 0216. Provenienza di diagnosi e allergie

Data: 2026-12-22

Stato: **Proposta**

## Decisione

Lo schema SQLite resta alla versione 20. Ogni diagnosi e allergia può contenere nel JSON cifrato un oggetto `attestation`. Una voce senza oggetto resta senza etichetta. Nessuna migrazione ricostruisce provenienze.

- **Con riscontro** (`documented`) richiede un documento che afferma il fatto sul paziente. La citazione letterale e l’identificativo dell’allegato conservato stanno in `evidence.quote` e `evidence.attachmentId`. Il testo dettato in visita non vale come riscontro. Se il documento conferma un racconto, si conserva anche chi ha parlato.
- **Riferito** (`reported`) indica chi attesta il fatto. Il campo facoltativo `by` distingue paziente (`patient`), familiare o assistente (`caregiver`) e medico (`clinician`). Una diagnosi posta in visita dal medico senza dubbi è riferita dal medico. Così si distingue la sua valutazione diretta dalla conferma documentale senza suggerire incertezza.
- **Da accertare** (`to_verify`) prevale sul documento. La voce resta fuori dalla conferma collettiva finché il medico sceglie questa etichetta. Una negazione o un fatto di un’altra persona non autorizzano una voce, neppure per dichiarare assenti le allergie.

La scelta del medico può ridurre la certezza. Per attribuire un riscontro occorre conservare la fonte. Cambiare descrizione, sistema, codice o sostanza rimuove l’attestazione precedente. Modificare il telefono non coinvolge le liste. L’app aggiornata conserva le proprietà sconosciute delle diagnosi rimaste nella lista. Un’app precedente può cancellare l’etichetta riscrivendo la lista. La perdita lascia la voce senza etichetta e non la rende accertata.

Le terapie usano lo stato e i campi di segnalazione esistenti. Uno stato non verificato prevale sulla fonte. Una segnalazione datata da documento dà Con riscontro, una da persona dà Riferito. In FHIR una segnalazione senza inizio usa dateAsserted e omette effectivePeriod. Le diagnosi riferite o da accertare hanno verificationStatus unconfirmed. Il contesto v2 degli agenti aggiunge la sola etichetta facoltativa, senza citazione.

## Contratto del deposito

Nel vettore facts della fonte PDF il kit può aggiungere `{"kind":"allergy","values":{"substance":"Penicillina","reaction":"Orticaria","severity":"moderate"},"quote":"Riferisce allergia alla Penicillina con Orticaria moderata"}`. Sostanza e citazione letterale di 12–600 caratteri sono obbligatorie. Reazione e gravità (mild, moderate, severe) sono facoltative. La gravità deve essere esplicita nella citazione (lieve, moderata, grave). Lo stesso nome di sostanza, ignorando maiuscole e spazi ripetuti, non crea una seconda allergia.

Il mandato distingue visita.proponi.allergia e visita.proponi.controllo. Il client conserva nel piano e nella ricevuta skipped, con tipo, posizione nel piano e operazione mancante. CLI e MCP riportano la stessa ricevuta. Il rinnovo richiede una nuova autorizzazione. Le estrazioni precedenti continuano a funzionare. Il client precedente può depositare i tipi che conosce sul server aggiornato e rifiuta un’estrazione contenente il tipo nuovo. Il deposito non registra fatti in scheda.

Si estende la [conferma delle voci chiare](0215-conferma-delle-voci-chiare.md). L’allegato di un riscontro deve essere già applicato o incluso nella stessa transazione. Il comando di conferma nativa resta integrale.
