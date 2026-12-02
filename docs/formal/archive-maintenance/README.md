# Sostituzione in manutenzione esclusiva

Due partecipanti possono aprire il file. Il primo può conservare una richiesta con la generazione osservata all’ammissione. La pubblicazione dell’intento chiude le nuove aperture. Il proprietario può entrare nella sezione esclusiva quando entrambi i lease sono stati rilasciati o ritirati dopo la terminazione del rispettivo processo. Dopo lo swap la generazione passa da 1 a 2.

| Proprietà | Osservazione sul codice |
| --- | --- |
| `Exclusive` | In `runWithSqliteMaintenance` il proprietario ricontrolla le registrazioni sotto il gate. `openAdmittedSqlite` chiude l’handle prima di ritirare la registrazione. |
| `ProtectedLease` | L’esame sotto il gate conserva il lease se il PID risponde, è riusato o il sistema non ne conferma l’assenza. |
| `BoundWrite` | Un handle chiuso rifiuta la scrittura. Su una nuova connessione, `assertArchiveGeneration` confronta la generazione sotto il lock della transazione. |

TLC cerca separatamente un ingresso prematuro e una scrittura sulla generazione cambiata. I testimoni raggiungono un intento con due partecipanti, una scrittura valida sul sostituto e il diniego della richiesta precedente. La prova SQLite attraversa un timeout con connessioni aperte, il drain, la sostituzione fisica e una nuova scrittura. Il mutante sul codice nega anche la generazione corrente.

Durante l'intento, `Retire` rappresenta la verifica del PID e la rimozione del record sotto il gate. Il gate serializza le modifiche alla directory. Le sonde assumono che i partecipanti condividano lo spazio dei PID. Dopo che il sistema ha confermato l'assenza del PID, il titolare del vecchio lease non può acquisire altri handle. Un processo successivo deve registrare un nuovo UUID prima di aprire l'archivio.

Il mutante `RequireAbsent = FALSE` rimuove un lease protetto. Il testimone `NoSwapAfterRetirement` raggiunge il completamento dello swap dopo un ritiro. Nel test SQLite un processo Web viene terminato con `SIGKILL` prima o dopo la pubblicazione dell'intento. Un test separato forza `EPERM` con l'handle ancora aperto. Il mutante sul codice che accetta questa risposta entra in manutenzione e il test lo rileva. Il modello verifica la possibilità del completamento con due partecipanti e uno swap. I tempi delle sonde, la validazione dei file e gli errori di sincronizzazione si verificano nel runtime.

Il modello rappresenta i partecipanti registrati sul filesystem locale e un solo swap. Il test compone le primitive usate dal proprietario. Il ciclo di arresto del processo Web e il suo IPC hanno prove distinte nel repository. La conferma clinica originaria è coperta da [first-visit-recipient](../first-visit-recipient/README.md). L’ammissione è descritta nell’[ADR 0142](../../adr/0142-sqlite-maintenance-admission.md).
