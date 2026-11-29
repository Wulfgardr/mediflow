# Revisione medica dopo la scadenza naturale del mandato

Una cassetta chiusa durante la validità del mandato può essere revisionata dal medico anche dopo la scadenza. Il deposito dell’agente e la conferma nativa richiedono invece che il mandato sia ancora valido. La sessione Web del medico, l’archivio, la revisione della cassetta, la versione della scheda e la provenienza del deposito devono soddisfare i controlli del rispettivo canale.

| Proprietà | Cosa verifica |
| --- | --- |
| `ExplicitReviewSurvives` | Una revisione esplicita altrimenti ammessa rimane disponibile dopo la scadenza, sia per la visita intera sia per la singola voce. |
| `QualifiedReviewOnly` | La decisione richiede una cassetta chiusa, provenienza verificata, agente attivo e autorità medica corrente. Il canale nativo controlla anche il termine attuale. |
| `NoExpiredDeposit` | L’agente perde il diritto di depositare alla scadenza, anche se aveva già aperto la cassetta. |

TLC varia l’ordine di chiusura, scadenza, revoca dell’agente, fine della sessione, deposito e revisione. `evidence` riassume i vincoli sul mandato originario, il collegamento con la registrazione e l’audit di chiusura. `doctor` riassume sessione, archivio e condizioni sulla scheda al commit. I tre mutanti alterano una regola ciascuno. I testimoni raggiungono la revisione dopo la scadenza con deposito negato, il diniego dopo revoca dell’agente e il deposito valido seguito dalla revisione.

La prova SQLite chiude due cassette con un orologio sintetico e presenta le richieste successive al termine naturale. Il mandato conserva il valore nullo di revoca. Un nuovo deposito viene respinto senza modificare cassetta e audit. Il medico può ancora applicare la visita o tenere la singola nota. Il test rilegge la voce sulla scheda e verifica agente e mandato nell’audit. Il mutante sul codice pretende un mandato ancora vigente anche nella revisione storica. Il caso automatico è respinto dal contratto del payload. Le prove preesistenti coprono separatamente la conferma nativa e le condizioni negative di ammissione.

La cassetta chiusa e ammessa è il punto di partenza di [agent-item-decision](../agent-item-decision/README.md), che verifica gli effetti delle decisioni cliniche successive.
