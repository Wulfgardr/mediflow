# ADR 0219 · Rileggere il diario prima di registrare un accesso

26 dicembre 2026 · **Proposed** · WUL-629

## Problema

Il medico rientra da una visita con un appunto sul telefono. Nel frattempo ha già registrato la stessa visita dalla coda Web. I due invii hanno identificativi diversi. Riprovare un invio a risposta persa e riconoscere che due appunti descrivono lo stesso accesso sono due problemi distinti.

## Contesto

Gli ADR 0053 e 0153 prevedono un identificativo stabile per riprovare una scrittura e un nuovo controllo delle autorizzazioni nella transazione. La versione anagrafica può restare invariata mentre cambia il diario. Il testo della nota è cifrato sul dispositivo.

## Opzioni

1. Confrontare sul server le note della stessa giornata. Richiederebbe il contenuto e potrebbe nascondere un secondo accesso.
2. Confrontare sul dispositivo e inviare subito. Una voce può arrivare fra lettura e scrittura.
3. Mostrare le possibili sovrapposizioni sul dispositivo e vincolare l’invio allo stato del diario che il medico ha visto.

## Decisione

Scegliamo la terza opzione. Solo il medico decide se registrare un altro accesso. Nessuna unione automatica. Il medico può escludere una nota ripetuta senza rinunciare alle altre proposte. Un diario incompleto va segnalato.

Con la lettura per persona il server restituisce un valore opaco e il numero delle voci attive. I due valori e la pagina provengono dalla stessa lettura. L’impronta include il riferimento alla persona, gli identificativi e le versioni delle voci attive della persona, anche oltre i filtri della pagina. Nessun testo entra nell’impronta.

La creazione di una nota può indicare lo stato atteso nel corpo. I client precedenti continuano a operare senza questa condizione. Un client nuovo può riconoscere l’assenza del supporto dalla risposta alla lettura. Una versione del server che rifiuta i campi sconosciuti respinge una scrittura condizionata se nel frattempo si è tornati a quella versione.

Dopo i controlli di permessi e ambito, un invio già riuscito con gli stessi dati riceve la ricevuta anche se il diario è cambiato. Lo stesso identificativo con altri dati resta un conflitto. Per una nuova scrittura lo stato va ricontrollato nella transazione. Se è cambiato si torna al confronto, senza salvare o registrare un evento di creazione.

## Conseguenze

Il costo della verifica dipende dal numero delle voci della sola persona selezionata. L’impronta è una condizione di concorrenza e non concede permessi. In caso di risposta persa si conserva la bozza con lo stesso identificativo e gli stessi campi cifrati. Una risposta 412 chiede di rileggere il diario. La scelta del medico vale per il confronto che ha visto, senza reinvio automatico.

Servono prove con due accessi distinti nello stesso giorno, nota corretta o rimossa, lettura parziale, rinnovo dei permessi e risposta persa. Un client precedente deve poter leggere e scrivere con lo stesso contratto di prima.
