# Ricevuta del comando di stato della terapia

Se il medico perde la risposta dopo il commit, può ritrovare la ricevuta anche dopo avere chiuso e riaperto l’archivio. Il server riconosce un secondo invio dello stesso comando. Un riuso dell’identificativo con un altro contenuto deve lasciare intatti terapia, audit e registro. Il protocollo Web è descritto nell’[ADR 0168](../../adr/0168-durable-therapy-status-command.md).

## Dal modello al prodotto

| Azione | Comportamento osservabile |
| --- | --- |
| `Confirm`, `Send`, `FailBeforeSend` | Il controller in `lib/therapy-status-command-confirmation.ts` acquisisce il marker prima del trasporto. Un fallimento di ammissione prima dell’invio si presenta come tentativo mai inviato. |
| `Commit`, `Retry` | Il servizio confronta i campi della richiesta con la riga esistente. Il writer applica il controllo di versione, aggiorna la terapia e scrive l’audit. Il servizio inserisce la ricevuta nella stessa transazione SQLite IMMEDIATE. Il retry rappresenta una seconda consegna al server. Nella UI la rilettura usa la porta per le ricevute. |
| `LoseReply`, `Close` | La perdita della risposta lascia il marker. Se la chiusura precede il commit, crea un terminale senza target. Se lo segue, conserva l’esito già registrato. |
| `Read`, `Restore` | Il controller confronta la ricevuta con una lettura separata della terapia. Mostra «registrato» per un effetto locale della generazione corrente se versione e stato coincidono. Negli altri casi presenta la ricevuta per la revisione. L’assenza lascia l’esito incerto. |

Il modello comprende due client, fino a due identificativi e una terapia. Ogni client può confermare una volta e ripresentare più volte la stessa richiesta. I due client possono scegliere lo stesso ID con target diversi. `Digest` rappresenta i valori confrontati, versione attesa e target. Il prodotto confronta direttamente la tupla. Operatore, paziente, terapia, generazione originale e protocollo sono fissi nello scenario. Il marker omette il target e la chiusura può quindi ritirare anche un intento ancora sconosciuto al server.

`SingleEffect` conta aggiornamenti e audit per ID e controlla la versione complessiva. `DistinctBinding` confronta lo stato prima e dopo una consegna con ID già usato e contenuto diverso. `TruthfulRead` confronta quanto mostrato con la ricevuta, l’origine e la riga clinica osservate in quella lettura. Le tre mutazioni riapplicano un terminale, accettano una collisione o trattano la storia come un effetto corrente. I testimoni raggiungono anche il commit ordinario, la risposta persa, il retry, la chiusura seguita da rilettura e il fallimento prima dell’invio.

La transazione è un’azione atomica. Il modello segue il risultato di una lettura conclusa, assume una sessione ammessa e omette tempi di rete, cifratura, propagazione del marker tra schede e guasti interni a SQLite. `Restore` rappresenta la consultazione di una ricevuta conservata dopo il ripristino, anche nel caso in cui la riga abbia gli stessi valori. Il modello non simula il merge dei backup né le fasi di ripristino. La visualizzazione resta riferita all’istante della lettura.

## Prova eseguibile

`npm run verify:formal-models` controlla le impronte, esegue TLC e avvia due processi Node successivi. Il primo scrive con il servizio reale in un archivio sintetico. Scarta la risposta e misura versione, audit e ricevute. Il secondo riapre lo stesso file, rilegge, ripete il comando e chiude. Il test verifica la versione, il riferimento esatto all’evento di audit e il contenuto della ricevuta. Nello stesso processo il controller Web recupera un marker sintetico, rilegge la terapia da SQLite e mostra «registrato». La porta registra una sola chiamata di lettura. Una copia del servizio che omette il confronto del target deve fallire sull’asserzione di collisione. I test del controller esercitano anche il journal indisponibile prima dell’invio, il reload con esito sconosciuto e la ricevuta importata.

Il modello [therapy-status](../therapy-status/README.md) descrive il controller PUT di ADR 0156. La UI lo usa ancora quando recupera un marker precedente. Per i nuovi comandi la prova sul ledger è quella di questa directory.

## Richiesta sostituita da un'altra scheda (WUL-990)

Il modello omette la propagazione del marker fra schede. Quando una scheda segue una richiesta propria e il marker condiviso ne contiene un'altra, il controller adotta la nuova con `replaced: true` e una ricevuta applicata produce la revisione, non «registrato». Le condizioni di `TruthfulRead` per mostrare «registrato» restano le stesse e diventano solo più strette. Il caso è provato in `lib/therapy-status-command-confirmation.test.ts` e nel percorso a due schede di `e2e/therapy-status-confirmation.spec.ts`.

## Reinvio della creazione da app abbinata (WUL-1029)

Il controllo di copertura include il writer condiviso. La modifica riguarda
la creazione, prima degli aggiornamenti descritti da questo modello. Il
nucleo del comando durevole conserva controllo di versione, audit e ricevuta
nella transazione esistente. Il reinvio di creazione è provato a parte nei
[test SQLite](../../../lib/therapy-required-audit.test.ts).

## Riconciliazione dal Dossier (WUL-847)

La creazione di una terapia da verificare controlla la fonte, il Diario e le
versioni delle terapie nella transazione che registra il nuovo dato e l’audit.
Il modello parte da una terapia esistente. Il codice da
`updateTherapyOperationInTransaction` in poi è invariato. I
[test della creazione](../../../lib/therapy-required-audit.test.ts) verificano
separatamente il rifiuto di una fonte superata e il collegamento al Diario.
