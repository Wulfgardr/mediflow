# Sostituzione in manutenzione esclusiva

Due partecipanti possono aprire il file. Il primo può conservare una richiesta con la generazione osservata all’ammissione. La pubblicazione dell’intento chiude le nuove aperture. Il proprietario può entrare nella sezione esclusiva solo dopo la chiusura di entrambe le connessioni. Dopo lo swap la generazione passa da 1 a 2.

| Proprietà | Osservazione sul codice |
| --- | --- |
| `Exclusive` | In `runWithSqliteMaintenance` il proprietario ricontrolla le registrazioni sotto il gate. `openAdmittedSqlite` chiude l’handle prima di ritirare la registrazione. |
| `BoundWrite` | Un handle chiuso rifiuta la scrittura. Su una nuova connessione, `assertArchiveGeneration` confronta la generazione sotto il lock della transazione. |

TLC cerca separatamente un ingresso prematuro e una scrittura sulla generazione cambiata. I testimoni raggiungono un intento con due partecipanti, una scrittura valida sul sostituto e il diniego della richiesta precedente. La prova SQLite attraversa un timeout con connessioni aperte, il drain, la sostituzione fisica e una nuova scrittura. Il mutante sul codice nega anche la generazione corrente.

Il modello rappresenta i partecipanti registrati sul filesystem locale e un solo swap. Il test compone le primitive usate dal proprietario. Il ciclo di arresto del processo Web e il suo IPC hanno prove distinte nel repository. La conferma clinica originaria è coperta da [first-visit-recipient](../first-visit-recipient/README.md). L’ammissione è descritta nell’[ADR 0142](../../adr/0142-sqlite-maintenance-admission.md).
