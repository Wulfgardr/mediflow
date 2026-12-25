# Recupero dopo la sostituzione del file SQLite

La pubblicazione del marcatore durevole decide quale archivio riaprire. Fino a quel punto il recupero conserva una copia indipendente dell’originale. Dopo il commit riapre il file corrente, che può già contenere scritture successive alla validazione. Durante la pulizia, un journal incompleto può richiedere un intervento anche se il file corrente è integro.

| Proprietà | Controllo |
| --- | --- |
| `MarkerChoice` | Il lato scelto dopo il riavvio concorda con il commit dello swap. |
| `OriginalAvailable` | Se l’originale ha lasciato il percorso attivo prima del commit, la sua copia rimane disponibile. |
| `Survivor` | Almeno un’immagine integra rimane disponibile anche durante la pulizia. |
| `OwnerTerminated` | Il recupero sceglie un archivio, o ritira l’intent di manutenzione, solo dopo l’arresto del processo che sostituiva. |

Dopo il riavvio il modello distingue tre esiti. Un journal valido porta alla scelta dell’archivio. Una prova parziale o un intent ancora presente senza journal porta alla sospensione. Senza journal né intent attivo il processo riapre il file corrente, anche quando rimane la ricevuta di un intent ritirato. Il controllo di avanzamento assume che il processo di avvio possa eseguire la verifica locale continuamente abilitata. Non impone nuovi tentativi in caso di sospensione.

TLC controlla il deadlock anche al secondo riavvio. I testimoni raggiungono ciascuna condizione di partenza e la riapertura con il solo intent ritirato. Togliendo la fairness, ciascuna delle tre proprietà ammette un’attesa infinita. Se il modello ignora l’intent già ritirato, TLC trova un deadlock dopo recupero, pulizia e nuovo arresto. La prova SQLite arresta lo swap dopo la preparazione e apre due volte l’archivio in processi distinti. Verifica contenuto, integrità e conservazione della ricevuta ritirata.

TLC interrompe la preparazione, il ritiro, l’installazione, la validazione, il commit e la pulizia. Il modello distingue il marcatore di manutenzione dalla decisione originaria, così una pulizia ripetuta dopo rollback conserva l’originale. Tre mutanti cambiano rispettivamente la scelta, la conservazione della copia e la conservazione del file attivo. I testimoni raggiungono rollback, riapertura del sostituto e sospensione durante la pulizia.

In `lib/sqlite-swap-recovery.test.ts` il processo che sostituisce SQLite termina in undici punti. Il processo superstite confronta il digest SHA-256 delle righe ordinate di ciascuna tabella e apre ogni valore con la chiave sintetica del lato atteso. Ripete la lettura dopo la pulizia. Le due chiavi e i contenuti differiscono, mentre schema, ID e conteggi coincidono. Con un journal ambiguo verifica anche che il recupero conservi i file. Il mutante eseguibile sospende un recupero per il quale le evidenze sono sufficienti.

Lo swap di produzione gira dentro la manutenzione esclusiva, quindi un arresto lascia anche l’intent. Il modello parte con l’intent presente o assente. Il recupero ritira l’intent solo se il journal permette di scegliere, mentre un intent senza journal resta fermo. Il mutante `CheckOwner = FALSE` recupera mentre il proprietario è ancora in esecuzione. Due testimoni raggiungono il ritiro con ripristino dell’originale e il fermo dopo uno swap già completato. In `lib/sqlite-swap-startup.test.ts` lo swap termina in ogni fase, con e senza intent, e il riavvio passa da `openDbServer()`, dal controllo Web dell’archivio e dal launcher Web, con proprietario terminato, vivo o con il PID riusato. I casi con prova insufficiente restano fermi senza cambiare un file. Il mutante eseguibile ritira l’intent di un proprietario diverso da quello del journal. Il modello non ripete l’arresto durante un recupero con intent. Nel codice l’intent del recupero ha un ruolo proprio: l’avvio seguente lo ritira se il processo non risponde e riprende, finché il recupero precedente non ha toccato i file; i test lo coprono con il recupero ucciso, con il recupero ancora vivo e con il gate finale occupato oltre il budget.

La prova riguarda l’interruzione di processo su storage locale. Le operazioni durevoli completate sono atomiche nel modello. Le prove SQLite preesistenti coprono anche errori di sincronizzazione, WAL e interruzione del ripristino. Il diniego di una vecchia conferma clinica sul sostituto ha una prova in [first-visit-recipient](../first-visit-recipient/README.md).

`lib/db-server.ts` non conserva più il riferimento alla prima connessione, che nessuno leggeva. Apertura, chiusura, sostituzione e recupero non cambiano; è aggiornato il solo digest del file.
