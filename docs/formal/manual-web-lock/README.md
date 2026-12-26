# Blocco manuale Web e richieste pendenti

La conferma del blocco richiede la chiusura dell’autorità Web e la revoca durevole dei mandati dell’attore per l’archivio corrente. Un errore durante la revoca lascia il blocco senza conferma. Il modello segue una richiesta ammessa prima del blocco fino al suo uso nella transazione, con due possibili autorità, Web e agente.

| Proprietà | Punto di verifica |
| --- | --- |
| `RetiredBeforeConfirmation` | `completeExactWebP3ApplicationLock` attende l’esito del ritiro sincrono, che comprende la revoca dei mandati registrata sul proprietario della sessione. |
| `NoLateWrite` | Il writer terapia controlla la proiezione Web nella transazione. Il canale agente risolve il mandato nella transazione prima di consegnare il controllo al writer. |

Quando il ritiro è iniziato, `LockReturnsReceipt` richiede che arrivi una ricevuta, anche di mancata conferma. Se il mandato è stato ritirato, `RetiredIsConfirmed` richiede la conferma. La fairness debole riguarda i due passi del server che producono la risposta. Il medico può anche non premere il pulsante e il corpo di una richiesta HTTP può restare pendente. Il modello ammette l’attesa terminale soltanto dopo la ricevuta e quando non rimangono richieste ammesse da consumare.

TLC raggiunge entrambi gli antecedenti con una richiesta già ammessa. Controlla il deadlock in ogni stato e, togliendo la fairness, trova per ciascuna proprietà una traccia che resta in attesa. La prova riguarda l’ordine dei passi del server e non stabilisce un limite di tempo per la consegna HTTP.

I due mutanti astratti anticipano la conferma oppure mantengono valida un’ammissione passata. TLC raggiunge una scrittura prima della conferma, il diniego per entrambe le autorità e il fallimento della revoca. La prova SQLite prepara un comando terapia, risolve la sessione e il mandato, attende la ricevuta e presenta nuovamente le richieste al confine di scrittura. Controlla stato e versione della terapia, registro dei comandi e audit. Una seconda prova sospende la lettura del corpo HTTP dopo l’ammissione, attende la conferma del blocco manuale e completa la lettura. La risposta attesa è HTTP 403. Un errore SQLite sull’audit della revoca deve produrre una ricevuta senza conferma anche al retry. Il mutante sul codice restituisce una ricevuta senza conferma dopo un ritiro riuscito.

La corrispondenza eseguibile riguarda il comando terapia Web e il canale transazionale agente. Estenderla a un altro writer richiede verificare il suo controllo di autorità al commit. Il blocco per inattività ha una politica distinta. La separazione fra sessione e generazione dell’archivio è esercitata in [first-visit-recipient](../first-visit-recipient/README.md).

## Raccordo WUL-590: permessi aggiunti dal medico

`extend` emette un mandato per l’agente scelto dal medico dentro la sessione Web corrente. Il blocco manuale lo revoca come ogni altro mandato dell’attore. La conferma del blocco e il controllo nella transazione restano quelli del modello.

## Raccordo WUL-973: rinnovo di un solo agente

`extend` senza permessi nuovi emette il mandato dell’agente scelto, con gli stessi controlli su sessione, archivio e revoca. Rifiuta anche un collegamento esterno senza consenso all’invio. Il blocco manuale lo revoca come gli altri. Il modello non cambia.

## Raccordo WUL-973: il mandato revocato ferma le sue app

`revokeMandate` revoca un mandato e le app che ha approvato nella stessa transazione. `revokeAll`, usato dal blocco manuale, continua a revocare solo i mandati. Conferma del blocco e controllo nella transazione non cambiano.
