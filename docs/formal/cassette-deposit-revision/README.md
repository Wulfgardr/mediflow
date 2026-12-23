# Revisione della cassetta durante il deposito

La cassetta nasce aperta alla revisione 1. Ogni voce nuova aggiunge una revisione e un evento di deposito. La chiusura aggiunge una revisione distinta. La ritrasmissione di una voce identica può restituire la ricevuta corrente anche dopo la chiusura.

| Proprietà | Cosa verifica |
| --- | --- |
| `OneRevisionPerItem` | La revisione è uguale a uno più il numero di voci distinte, con un incremento ulteriore per la chiusura. Il numero di audit di deposito coincide con quello delle voci. |
| `StaleDeliveryInert` | Una nuova voce preparata su una revisione superata lascia invariata la cassetta. |
| `ClosedCassetteFrozen` | Anche una nuova voce che cita la revisione finale viene respinta dopo la chiusura. |

Due richieste conservano separatamente la propria revisione attesa. TLC può consegnarle in qualunque ordine, ripeterle o aggiornare la revisione per una nuova preparazione. La chiusura ha anch’essa una revisione attesa. Ogni consegna rappresenta una transazione SQLite. Tre mutanti alterano rispettivamente incremento, confronto di revisione e controllo dello stato. I testimoni raggiungono un conflitto a cassetta aperta, una consegna tardiva dopo la chiusura e due depositi con replay.

Il test eseguibile usa lo schema di prodotto e voci cifrate sintetiche. I due depositi partono dalla stessa revisione. Per il secondo servono un diniego e una nuova preparazione. Il test confronta l’intera riga e tutti gli audit prima e dopo il diniego, il replay e la chiusura su revisione superata. Dopo la chiusura prova una voce nuova con tre revisioni attese e rilegge i due elementi cifrati. Il mutante sul codice altera solo l’incremento del deposito riuscito.

Il modello descrive una sola cassetta e due ID di voce. La correzione tramite una cassetta sostitutiva appartiene a un altro flusso. [Agent-item-decision](../agent-item-decision/README.md) parte dalla cassetta chiusa.

## Provenienza clinica

Requested include una terza proposta esclusa dal mandato. Il filtro di depositPreparedAgentVisit precede il salvataggio del piano e la prima richiesta. La voce esclusa non occupa una revisione. Le altre due possono essere ripetute anche dopo la chiusura.

## Raccordo WUL-973: una sola lettura degli eventi della cassetta

`agentCassetteEvent` legge scarto, sostituzione e correzione aperta con medico, agente, tipo e cassetta, senza il mandato: la sostituzione porta il mandato della correzione, che dopo uno sblocco è diverso. L'evento di scarto porta sempre il mandato della sua cassetta, quindi il risultato non cambia. Revisione, apertura, aggiunta e chiusura restano quelle del modello.

## Raccordo WUL-590: permessi aggiunti dal medico

`agentCassetteReviewStatus` confronta le voci con la richiesta dell’agente e con i permessi aggiunti presenti nel mandato del deposito e autorizzati nell’audit entro la sua emissione. Un gesto successivo emette un altro mandato e non cambia l’esito delle cassette già chiuse. Revisione, apertura, aggiunta e chiusura restano quelle del modello.
