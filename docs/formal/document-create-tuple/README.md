# Nuova scheda da documento

La creazione riuscita deve lasciare una sola scheda del paziente, il legame con la sede, il documento collegato e l’audit della creazione. L’evento `patient.create.issued` viene registrato prima della conferma. Può quindi sopravvivere a una creazione interrotta. [ADR 0042](../../adr/0042-document-driven-new-patient-review-and-prudent-therapy-persistence.md)

| Passo | Corrispondenza in `lib/patient-document-create-command.ts` |
| --- | --- |
| Emissione e revisione | `open` conserva la fonte e registra l’emissione. `preview` rilegge la fonte, verifica i campi approvati e prepara l’ID del paziente. |
| Invio e revoca | `execute` controlla la ricevuta e consuma l’approvazione. Durante la conferma la seconda istanza può ritirare il comando. All’ingresso nella transazione il writer ricontrolla ricevuta, approvazione e fonte. |
| Inserimenti e commit | Nella transazione IMMEDIATE il writer inserisce paziente, associazione alla sede, allegato, evento `attachment.created` ed evento `patient.created`. Quest’ultimo contiene la ricevuta per la tupla comando, paziente, sede e fonte. |
| Rilettura e retry | `receipt` legge il terminale per ID e proprietario. Un altro `execute` con ricevuta durevole restituisce il terminale. L’assenza di ricevuta lascia l’esito sconosciuto. |

Il modello comprende un comando, un emittente, una seconda istanza dello stesso proprietario e una fonte con due revisioni. La revisione simbolica rappresenta il confronto con l’istantanea della fonte. L’approvazione appartiene all’emittente. Le due istanze possono leggere il terminale e ripresentare il comando concluso. Una revoca autorizzata può vincere prima del commit. Le cinque fasi di scrittura servono a collocare un’interruzione nella transazione: la visibilità esterna coincide con il commit.

`CompleteTuple` controlla che le cinque parti durevoli siano presenti insieme e che la ricevuta concordi con l’effetto. `AtMostOnce` limita a uno gli effetti per comando. `ReviewedSource` impedisce il commit di una revisione diversa da quella approvata. I corrispondenti mutanti rendono visibile una scrittura intermedia, ripetono un effetto alla riconsegna o ammettono una fonte cambiata. I testimoni raggiungono la creazione, il retry dopo risposta persa, la revoca, l’interruzione e il ritiro di una revisione scaduta.

## Prova su file

Il test `document creation tuple survives reopen exactly once at every insert boundary` usa undici archivi sintetici. Dieci casi interrogano il writer prima e dopo ciascuno dei cinque INSERT. Una sonda registra che la scrittura scelta è stata raggiunta prima di interrompere la transazione. Nell’undicesimo caso la transazione termina. In ogni caso un secondo processo riapre lo stesso file, legge la ricevuta e tenta la riconsegna. Il test confronta i conteggi, gli eventi per ID di comando e i riferimenti al paziente, alla sede e all’allegato. Dopo il rollback resta l’evento di emissione. Dopo il commit resta una sola tupla completa. Il mutante sul codice perde il risultato del replay pur conservando la ricevuta. Altri due casi esercitano il cambio della fonte e la revoca da una seconda istanza.

Il comando generale è `npm run verify:formal-models`. Le impronte identificano writer e test. La prova usa SQLite e il servizio del comando con dati sintetici. La conferma del medico nella fixture di processo è simulata. Le porte HTTP, l’estrazione dei campi dal documento e la resa grafica richiedono prove distinte.

`lib/patient-document-create-command.test.ts` conferma il PIN con il verificatore condiviso, invece che con un involucro senza utilizzatori. Il modello e le asserzioni non cambiano; è aggiornato il solo digest della prova.
