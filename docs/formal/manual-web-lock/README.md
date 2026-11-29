# Blocco manuale Web e richieste pendenti

La conferma del blocco richiede la chiusura dell’autorità Web e la revoca durevole dei mandati dell’attore per l’archivio corrente. Un errore durante la revoca lascia il blocco senza conferma. Il modello segue una richiesta ammessa prima del blocco fino al suo uso nella transazione, con due possibili autorità, Web e agente.

| Proprietà | Punto di verifica |
| --- | --- |
| `RetiredBeforeConfirmation` | `completeExactWebP3ApplicationLock` attende l’esito del ritiro sincrono, che comprende la revoca dei mandati registrata sul proprietario della sessione. |
| `NoLateWrite` | Il writer terapia controlla la proiezione Web nella transazione. Il canale agente risolve il mandato nella transazione prima di consegnare il controllo al writer. |

I due mutanti astratti anticipano la conferma oppure mantengono valida un’ammissione passata. TLC raggiunge una scrittura prima della conferma, il diniego per entrambe le autorità e il fallimento della revoca. La prova SQLite prepara un comando terapia, risolve la sessione e il mandato, attende la ricevuta e presenta nuovamente le richieste al confine di scrittura. Controlla stato e versione della terapia, registro dei comandi e audit. Una seconda prova sospende la lettura del corpo HTTP dopo l’ammissione, attende la conferma del blocco manuale e completa la lettura. La risposta attesa è HTTP 403. Un errore SQLite sull’audit della revoca deve produrre una ricevuta senza conferma anche al retry. Il mutante sul codice restituisce una ricevuta senza conferma dopo un ritiro riuscito.

La corrispondenza eseguibile riguarda il comando terapia Web e il canale transazionale agente. Estenderla a un altro writer richiede verificare il suo controllo di autorità al commit. Il blocco per inattività ha una politica distinta. La separazione fra sessione e generazione dell’archivio è esercitata in [first-visit-recipient](../first-visit-recipient/README.md).
