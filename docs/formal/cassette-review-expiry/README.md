# Revisione medica dopo la scadenza del mandato o lo scollegamento dell’agente

Il medico può applicare una visita chiusa mentre l’agente era autorizzato anche dopo la scadenza del mandato o lo scollegamento. La regola vale per la visita intera e per la singola voce. La conferma nativa richiede ancora un agente attivo e un mandato valido al commit.

| Proprietà | Cosa verifica |
| --- | --- |
| `ExplicitReviewSurvives`, `DisconnectedReviewSurvives` | La scadenza e lo scollegamento lasciano disponibile la revisione esplicita di un deposito verificato. |
| `QualifiedReviewOnly` | La decisione richiede una ricevuta di chiusura, la provenienza verificata e una sessione medica valida al momento della revisione. Il canale nativo verifica anche l’accesso attuale dell’agente. |
| `NoExpiredDeposit`, `NoRevokedDeposit` | Un agente scaduto o scollegato non può depositare, anche se apre una nuova visita. |

TLC varia l’ordine di chiusura, scadenza, revoca, fine della sessione medica, deposito e revisione. `evidence` rappresenta i controlli sul mandato originario, sulle operazioni concesse e sulla ricevuta di chiusura. `doctor` rappresenta sessione, archivio e controlli sulla scheda al commit. `Deposit(TRUE)` tenta il deposito in una nuova cassetta. I testimoni raggiungono sia la revisione dopo scadenza sia la revisione dopo revoca con un nuovo deposito respinto. I mutanti reintroducono i blocchi storici oppure indeboliscono i controlli di ammissione.

Le prove SQLite esercitano la scadenza naturale, il token iniziale del kit e un mandato rinnovato. Dopo lo scollegamento verificano il rifiuto del token e del rinnovo, la scrittura medica sulla scheda e la provenienza nell’audit. I mutanti sul codice reintroducono la verifica del termine attuale o il blocco di ogni agente revocato. Il conteggio prima della revoca è verificato sul codice e sul percorso Web.

La cassetta chiusa e ammessa è il punto di partenza di [agent-item-decision](../agent-item-decision/README.md).

## Raccordo WUL-1006. Prova di lettura dei campi cifrati

`commitAgentVisit` e `decideAgentVisitItem` rifiutano con 409, nella transazione e dopo il controllo di versione della scheda, una diagnosi o un'esenzione che sostituirebbe un campo cifrato senza l'impronta dell'involucro letto (`lib/locked-field-read-proof.ts`). È un diniego prima del commit, già previsto dal modello, e lascia scheda, cassetta e audit invariati. Scadenza, revoca, sessione medica e revisione esplicita non cambiano.

## Provenienza clinica

La nuova operazione richiede un permesso al deposito. La decisione su un’allergia passa da Review come ogni altra proposta chiusa. La validità della fonte clinica è distinta dalla prova di autorizzazione evidence del modello.

Il confronto della dose scritta nel nome del farmaco aggiunge un 409 prima del commit, già previsto dal modello. Scadenza, revoca e sessione medica non cambiano.

## Raccordo WUL-973: una sola lettura degli eventi della cassetta

`agentCassetteEvent` legge scarto, sostituzione e correzione aperta con medico, agente, tipo e cassetta, senza il mandato: la sostituzione porta il mandato della correzione, che dopo uno sblocco è diverso. L'evento di scarto porta sempre il mandato della sua cassetta, quindi il risultato non cambia. Ammissione, scadenza e revoca restano quelle del modello.

Un piano senza `planVersion`, due dosi diverse o una terapia «Da verificare» già in corso ricevono un 409 prima del commit, già previsto dal modello.

## Raccordo WUL-852: omonimi nella nuova scheda

`commitAgentVisit` rifiuta con 409 una nuova scheda se nell’ambulatorio c’è un omonimo che il medico non ha dichiarato come altra persona nella versione corrente. È un diniego prima del commit, già previsto dal modello: scheda, cassetta e audit restano invariati. Scadenza, revoca, sessione medica e revisione esplicita non cambiano.

## Raccordo WUL-590: permessi aggiunti dal medico

`evidence` comprende i permessi che il medico ha aggiunto dopo l’abbinamento, presenti nel mandato del deposito e autorizzati nell’audit entro la sua emissione. Il gesto sostituisce il mandato corrente, come un rinnovo. Una visita chiusa prima resta disponibile alla revisione esplicita e un agente scaduto o scollegato continua a non poter depositare.

## Raccordo WUL-852: soli scarti dopo una voce registrata

Il piano di revisione può non contenere voci da scrivere se la visita ne ha già una registrata e quelle rimaste sono scartate. Mandato, scadenza, stato del deposito e generazione si controllano prima, come per ogni piano.

## Raccordo WUL-973: rinnovo di un solo agente

Il medico può emettere un nuovo mandato per un solo agente registrato. È lo stesso passo del rinnovo allo sblocco e un agente scollegato lo riceve negato. È negato anche a un vecchio collegamento esterno senza consenso all’invio. Le prove preparano i depositi senza consenso all’invio togliendolo dopo il collegamento, che ora lo richiede. Scadenza, revoca e revisione esplicita non cambiano.

## Raccordo WUL-973: il mandato revocato ferma le sue app

Revocare un mandato scollega nella stessa transazione le app che ha approvato. Per ognuna è lo stesso passo dello scollegamento: nega deposito e rinnovo e lascia disponibile la revisione esplicita delle visite chiuse. Nel kit locale sono stati tolti controlli già compiuti da `register` e `revoke`.

## Raccordo WUL-852: nuova scheda senza codice

Il contratto del piano ammette una nuova scheda con il codice vuoto e l’anno di nascita stimato. Mandato, scadenza, stato del deposito e generazione si controllano prima, come per ogni piano.

## Raccordo WUL-973: gruppi, scarti e ricevute

`Review("whole")` comprende il gruppo che tiene alcune voci, ne scarta altre e ne rinvia altre ancora. `Review("item")` comprende il gesto sulla singola voce. Il modello segue una sola decisione. L’ordine fra più decisioni è descritto in [agent-item-decision](../agent-item-decision/README.md). Il gruppo che scrive un’osservazione riceve un 409 senza effetti, anche quando il modello ammette la revisione.

Se la risposta si perde e poi il mandato scade o l’agente viene scollegato, la stessa richiesta restituisce la prima ricevuta e la prova resta leggibile nella visita. Con la sessione finita la ripetizione è negata. La prova «CassetteReviewExpiry: scadenza…» in `lib/agent-visit-application.test.ts` percorre questi ordini su SQLite, insieme ai tentativi di deposito. TLC non descrive la ripetizione e la ricevuta.

La ripetizione dopo la scadenza restituisce la ricevuta solo se l’evento del gruppo è unico e coerente. In caso contrario risponde 409 `unverified` senza scrivere. Il controllo segue l’ammissione e non cambia scadenza, sessione o archivio richiesti da `Review`. Lo verifica `lib/agent-visit-application-certain-receipt.test.ts`.

La lettura dell’esito di una conferma conserva i controlli su medico, agente e archivio. Un riferimento negato, doppio o senza prova completa non riceve l’esito di un atto successivo, né lo stato di una visita sostituita o ancora aperta. Ammissione e scadenza in `Review` non cambiano.
