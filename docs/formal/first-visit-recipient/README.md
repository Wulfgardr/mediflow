# La prima scrittura della visita

Il medico rivede la scheda A. Durante la conferma la rilettura può trovare B oppure il ripristino può sostituire l’archivio con uno che contiene lo stesso identificativo alla stessa versione. La prima nota deve arrivare alla scheda verificata, nell’archivio in cui è stata preparata la conferma.

| Passaggio | Riferimento nel prodotto |
| --- | --- |
| Revisione iniziale | `inspectAgentVisit` in `lib/agent-visit-review.ts` abbina l’identità della cassetta a una sola scheda attiva. |
| Rilettura e presentazione | `attemptNativeConfirmation` in `lib/agent-incoming.ts` confronta scheda e versione rilette con la revisione iniziale. `agentVisitPresentation` prepara i dati mostrati al medico. |
| Conferma | `presentVisitConfirmation` in `lib/agent-visit-confirmation.ts` lega il piano alla preparazione. La prova firmata comprende il piano e la presentazione. |
| Prima scrittura | `commitAgentVisit` in `lib/agent-visit-application.ts` verifica sessione, generazione, piano e stato del paziente nella transazione che scrive le voci. |
| Sostituzione | `restoreBackupArtifact` in `lib/backup-restore-executor.ts` ruota la generazione nella transazione del ripristino portabile. |

## Modello e prova sul codice

Il modello parte con una cassetta già revisionata, due possibili destinatari, una sessione, una generazione e una versione iniziali. `Select` cambia la scheda candidata alla rilettura. Se il cambio avviene prima di `Show`, il confronto può fermare la presentazione. Dopo `Show` il destinatario è fissato nel piano. `Edit` avanza la versione e `Replace` cambia l’archivio riportando la versione al valore iniziale. `EndSession` rappresenta il venir meno della sessione originaria. Il modello raccoglie l’approvazione valida e la transazione in `Commit`.

TLC verifica il destinatario della prima riga, la generazione in cui compare e l’assenza di scritture sui percorsi di conflitto. Il comando `npm run verify:formal-models` verifica anche due mutazioni del modello che eliminano separatamente i confronti di destinatario e generazione. I testimoni raggiungono un commit valido dopo un cambio di selezione, un conflitto ordinario di versione e il rifiuto su un archivio sostitutivo con la stessa versione.

La prova in `lib/agent-incoming.test.ts` usa due schede sintetiche. La lista di pazienti visibili, il trasporto e la conferma del sistema operativo sono sostituiti nella fixture. Revisione, preparazione, composizione del piano, verifica della prova, writer SQLite e ripristino portabile eseguono codice di prodotto. Il test osserva il piano presentato, il destinatario della nota e le tabelle cliniche e di audit dopo il diniego. Una copia temporanea senza il confronto del primo destinatario deve fallire sull’asserzione che la scheda discordante non arrivi alla presentazione.

Il modello rappresenta un solo tentativo e una sola sostituzione. L’identità clinica iniziale e l’approvazione del sistema operativo sono premesse. La firma e la cifratura sono astratte. La prova del writer riguarda la conferma nativa di una visita già associata a una scheda esistente. La creazione di una nuova scheda e la decisione per singola voce seguono percorsi distinti. Le impronte in `coverage.json` segnalano i file da riesaminare quando cambia il codice.

Le guardie del modello riassumono più confronti del prodotto. Il mutante eseguibile riguarda solo la rilettura del destinatario nel browser e si ferma quando un piano discordante raggiunge la presentazione simulata. Il server effettua anche un confronto con la preparazione della conferma. Per il ripristino la prova osserva l’esito complessivo dei controlli su sessione, generazione e cassetta. L’uguaglianza di ID e versione è verificata sulla riga del nuovo archivio prima di consegnare la vecchia conferma.

## Raccordo WUL-991: data di assegnazione nel piano di ripristino

`lib/backup-restore-executor.ts` passa a `planBackupRestore` il manufatto intero invece del solo payload. Il piano usa la data di creazione del backup per le assegnazioni alla sede prive di ogni data, così anteprima e scrittura producono lo stesso valore. Generazione, sessione, cassetta e conferma del primo destinatario non cambiano; la prova è in `lib/backup-restore-receipt.test.ts`.

## Raccordo WUL-976: rilettura senza riaprire le visite invariate

`readAgentIncoming` riusa la revisione di una visita solo se la cassetta (revisione, stato, voci decise), le schede con lo stesso codice fiscale (id, versione, archiviazione, cancellazione), il medico, l’ambulatorio e la generazione dell’archivio non sono cambiati. Un ripristino con stesso id e stessa versione cambia la generazione e obbliga a una nuova revisione. `attemptNativeConfirmation` continua a rileggere cassetta e schede senza riuso. Una scrittura interrompe la rilettura automatica in corso; la decisione per singola voce aggiorna la coda dalla ricevuta. Il destinatario della prima scrittura non cambia.

## Raccordo WUL-1006: prova di lettura sulle voci di diario

`updateEntryOperationInTransaction` aggiunge, dopo l’autorità di rete, il diniego per un campo cifrato sostituito senza prova di lettura. `lib/agent-visit-confirmation-browser.ts` usa l’impronta SHA-256 condivisa al posto della copia locale, con lo stesso risultato. Destinatario, ordine e conferma della prima visita non cambiano.

`commitAgentVisit` e `decideAgentVisitItem` rifiutano con 409 una diagnosi o un'esenzione che sostituirebbe un campo cifrato non letto; `lib/agent-incoming.ts` allega le impronte della scheda del paziente destinatario all'applicazione, alla conferma nativa e alla decisione per voce. Il destinatario non cambia: la prova si calcola sulla scheda già scelta.

## Provenienza clinica

Le liste cifrate di allergie e diagnosi seguono lo stesso destinatario di writeAgentItem. La scelta della provenienza precede Show. Non cambia la verifica della versione, della sessione o della generazione alla consegna.

Un'allergia già in scheda con reazione o gravità diverse, o una terapia con una dose diversa nel nome, ferma la voce prima di Show. È un rifiuto in più prima della conferma: destinatario, versione, sessione e generazione restano gli stessi.

## Raccordo WUL-918: citazione riletta nella trascrizione

Prima di Show, `inspectAgentVisit` rilegge la voce citata anche nelle trascrizioni della stessa visita. Se il dettato riguarda un’altra persona, nega il fatto o non contiene il passaggio della nota, la voce resta da decidere. È un rifiuto in più prima della conferma: destinatario, versione, sessione e generazione restano gli stessi. Il motivo riporta la frase del dettato e compare solo nella revisione sul Mac, fuori dal piano e dalla presentazione. Le prove sono in `lib/agent-visit-transcript.test.ts`, in `lib/agent-visit-transcript.property.test.ts` e in `lib/agent-incoming.test.ts`.

## Raccordo WUL-973: esito letto dalla chat

La conferma nativa si apre solo se nessuna voce è decisa, come il client già richiedeva. Una visita decisa nel frattempo, o con il mandato revocato, viene ritirata prima di offrire il posto a un'altra. Due diagnosi distinte con lo stesso codice entrano nella stessa lista, mentre una voce già in scheda non porta alcuna lista. Se una voce diventa «già in scheda» dopo la lettura del medico, o due proposte della visita indicano dosi diverse dello stesso farmaco, il piano si ferma senza scrivere. Il piano porta `planVersion`: senza quel segno, o con un altro numero, è rifiutato prima di Show e di Commit. Le voci di uno stesso piano si scrivono dalla dose più completa, nella stessa transazione. Destinatario, versione, sessione e generazione del piano non cambiano.

## Raccordo WUL-852: nome trovato e omonimi nella nuova scheda

`inspectAgentVisit` aggiunge alla nuova scheda i testi in cui cercare il nome. `lib/agent-incoming.ts` pubblica l’elenco dei pazienti già riletto e, quando il server rifiuta per un omonimo, aggiunge le schede ricevute e rilegge l’elenco dopo il rifiuto. `commitAgentVisit` confronta gli omonimi solo quando crea la scheda, prima di inserirla. La dichiarazione «È un’altra persona» indica scheda e versione mostrata: se la scheda cambia, la creazione è rifiutata di nuovo. Codice, nome e dichiarazioni scritti dal medico restano nella coda, legati a visita e revisione, servono solo a preparare la nuova scheda e si cancellano con la fine della sessione. La conferma nativa resta riservata alle visite già associate a una scheda: destinatario presentato, versione, sessione e generazione non cambiano, e il modello continua a escludere la creazione della scheda.

Le letture della coda, del profilo e dell’ambulatorio in `lib/agent-incoming.ts` segnalano la sessione negata con la sessione catturata all’inizio. È l’`EndSession` del modello riconosciuta prima dal browser: non aggiunge scritture, e la preparazione e la consegna della conferma restano verificate dal server.

## Raccordo WUL-852: scheda scelta dal medico

Per una visita depositata senza codice fiscale `inspectAgentVisit` prende il destinatario dalla scelta del medico, o dal codice che il medico ha dichiarato del paziente. `lib/agent-incoming.ts` conserva la scelta per visita e revisione. A ogni cambio toglie la scheda precedente dalla coda e rilegge. Prima di ogni scrittura `reopenForApplication` rifiuta se la revisione usa una scelta diversa da quella corrente: è lo stesso confronto fra revisione e rilettura, applicato alla fonte del destinatario. Queste visite escono da `attemptNativeConfirmation` prima della preparazione, quindi restano fuori dal modello, che continua a riguardare la conferma nativa. Per le visite con codice l’abbinamento, il riuso della revisione e la conferma non cambiano. Le decisioni segnate sulle voci di queste visite partono con l’applicazione e non toccano destinatario, versione o generazione. Dopo la prima voce registrata il piano può contenere solo scarti: `commitAgentVisit` ricontrolla destinatario e versione, non scrive nella scheda e rifiuta se nessuna voce è registrata. La conferma nativa richiede ancora almeno una voce. Le prove sono in `lib/agent-visit-without-code.test.ts`.

## Raccordo WUL-852: nuova scheda senza codice

La nuova scheda può nascere senza codice fiscale, con la nascita esatta o stimata. `commitAgentVisit` controlla identificativo e nascita prima di inserirla, nella stessa transazione delle voci. Se il browser non riceve risposta ripete una volta la stessa richiesta: il server la riconosce dall’impronta e restituisce la ricevuta senza scrivere. Se anche la seconda richiesta non riesce, l’esito resta dichiarato incerto finché una rilettura non trova la visita. Il pulsante dice allora «Riprova» e ripete l’applicazione con gli stessi controlli. `reopenForApplication` rifiuta anche una visita con voci registrate dopo la revisione. Se il medico ha dichiarato un codice del paziente, il browser non crea la scheda senza quel codice: è un rifiuto prima dell’invio. La rilettura delle visite uscite dalla coda cambia solo i messaggi. La creazione resta fuori dal modello e dalla conferma nativa. Destinatario, versione, sessione e generazione delle altre visite non cambiano. Le prove sono in `lib/agent-visit-without-code.test.ts`.

## WUL-918 · Conferma della singola voce

Un dubbio sul soggetto, una negazione o una terapia ritirata fermano la conferma nativa prima di `Show`. In «Da decidere» il medico può attribuire una singola voce al paziente. Il gesto segue la correzione web e lascia la traccia `corrected`. Restano i controlli su fonte, valori e stato della terapia. Prima della scrittura si rileggono deposito, destinatario e versione della scheda. Il server verifica sessione, generazione dell’archivio e destinatario delle voci già applicate. Il gesto non modifica le transizioni del modello. La nuova scheda resta fuori dal modello.

La prova in `lib/agent-incoming.test.ts` parte dalla proposta sulla terapia di un familiare, verifica che il riquadro nativo non presenti il piano e applica le altre voci. Dopo il tocco, due consegne della stessa richiesta producono una sola terapia e un solo evento per la voce. La prova rifiuta anche la richiesta senza sessione web.

Il medico può confermare la coppia codice e sistema scritta nella diagnosi del documento. La scelta riguarda il contenuto della voce e precede `Show`. Restano invariati il destinatario, la sessione e la generazione dell’archivio controllati da `Commit`. La prova sul pulsante verifica anche che la visita bloccata o una scelta incompleta impediscano il gesto.

La visita conserva i fermi calcolati sulla fonte originale prima di leggere la trascrizione. Il controllo delle citazioni precede ancora `Show`. La prova generativa confronta ogni esito chiaro con l’esito sulla fonte, comprese le voci per cui il medico deve scegliere lo stato. Le condizioni su destinatario, sessione, versione e generazione in `Commit` restano invariate.

## WUL-852 · Le voci rimandate

Il modello termina con la prima scrittura. Da quel momento la coda Web del medico riceve con la visita il campo facoltativo `recipientIds`. L’audit identifica la scheda con `patient.updated`, con `patient.created` quando la scheda ha l’identificativo della visita o, per le vecchie visite automatiche, con la ricevuta `automatic:<id>`. Un semplice scarto lascia invariato l’abbinamento iniziale.

La coda rilegge quella scheda per ID e confronta i PDF con il suo codice fiscale. Prima della scrittura ricontrolla ID, versione e codice. Una scheda assente, archiviata, eliminata o priva di codice valido ferma la visita, così come due destinatari o un ripristino senza audit verificabile. Se la visita ha già voci registrate, il server scrive solo quando l’audit indica una sola scheda, uguale a quella richiesta. Altrimenti risponde 409.

Una visita di un archivio precedente resta ferma e riceve sempre `recipientIds`. L’audit può mancare o essere incompleto e il ripristino non registra se è completo. L’assenza di voci registrate quindi non prova che la visita sia intatta. La coda mostra una scheda solo se l’audit ne indica una, anche quando manca `agent.item.applied`. Negli altri casi, comprese le visite mai decise, non abbina per codice: mostra i dati del deposito come tali e l’invito a cercare la persona e a controllare che cosa è già in cartella. Se non risultano né voci né schede, confronta i PDF con il codice del deposito e segnala quelli diversi. La visita ferma con una scheda registrata invita ad aprire i PDF solo se ne ha. Altrimenti chiede di controllare che cosa è già in cartella. Cambia il testo del fermo: la visita resta ferma e il modello non cambia.

Le prove in `lib/agent-incoming.test.ts` coprono il riuso della revisione, il rifiuto del server se cambia il destinatario e il ripristino con audit assente, incompleto e completo. La conferma nativa rimane riservata alla prima decisione.

`lib/agent-incoming.test.ts` non simula più una tabella di esenzioni che il client non espone. Le prove restano le stesse; è aggiornato il solo digest del file.

Nella stessa prova il mandato senza consenso nasce ora con il consenso, che viene tolto dopo l’approvazione: un collegamento senza consenso non si approva più. Il deposito parte dallo stesso stato di prima. Destinatario, versione, sessione e generazione non cambiano.

## Raccordo WUL-1018: visita con richiamo inviata dalla rete

`createEntryWithFollowUpOperation` riguarda solo la voce inviata da un dispositivo abbinato, che non passa da `commitAgentVisit`. La prima nota della visita continua a usare `createEntryOperationInTransaction` in modalità Web, con lo stesso rifiuto se l’identificativo esiste già. Il confronto per la ripetizione di rete e delle scale considera gli stessi campi. L’impronta del richiamo nell’evento di creazione serve solo a riconoscere quella ripetizione. Destinatario, versione, sessione e generazione non cambiano.

## Raccordo WUL-852: limite alle letture

Ogni lettura fatta da `lib/agent-incoming.ts`, `lib/agent-visit-review.ts` e dalla rubrica scade dopo 60 secondi. Una rilettura scaduta lascia la coda com’era. Se scade una lettura prima di Show o prima dell’invio, il tentativo si ferma senza scrivere. L’invio al server non ha limite, non si interrompe e non si ripete per questo motivo. Il controllo periodico non aspetta più la fine di un tentativo nativo per rileggere la coda, e ne avvia uno solo per volta. Il confronto fra la cassetta riletta e la revisione iniziale resta lo stesso, scritto una volta sola. Se la lettura fallisce, la schermata non dichiara vuota la coda. Destinatario, versione, sessione e generazione non cambiano. Le prove sono in `lib/agent-incoming.test.ts`.

## Raccordo WUL-629 sul diario riletto al rientro

La nota confermata da «Da decidere» continua a passare da `writeAgentItem` in modalità web, con l’identificativo della scheda confermata. Qui `expectedDiaryState` è assente. Restano invariati il destinatario della prima nota, la sessione, la generazione e il controllo della versione.

Solo la creazione da un dispositivo abbinato può richiedere il confronto con il diario letto. Nella stessa transazione, dopo aver verificato i permessi e riconosciuto un eventuale invio identico, una nuova richiesta con il diario superato si ferma con `412 DIARY_CHANGED` prima di scrivere nota, richiamo o evento. Lo verificano `lib/network-entry-commit-currentness.test.ts` e `lib/network-visit-follow-up.test.ts`.

## Raccordo WUL-973: decisioni fra presentazione e conferma

Dopo `Show` il medico può decidere dal Web una voce o un gruppo. Se scrive nella scheda presentata, ne avanza la versione e la conferma nativa si ferma come dopo `Edit`. Uno scarto o una scrittura in un’altra scheda non cambiano quella versione. In questi casi `commitAgentVisit` rifiuta il piano perché non corrisponde più alle voci in attesa. È un rifiuto in più rispetto a `Commit`, senza scritture. Il modello non rappresenta le singole voci, quindi TLC non verifica questo controllo.

Le voci rimaste possono entrare solo nella prima scheda scritta. Uno scarto non fissa il destinatario. Le prove «FirstVisitRecipient: decisione arrivata…» in `lib/agent-visit-application.test.ts` coprono le decisioni nella scheda presentata, in un’altra scheda e lo scarto, con la ripetizione dopo una risposta persa.

## WUL-973 · Visite in coda a fine sessione

La coda può chiudersi mentre il medico applica una visita. Se la risposta arriva prima che termini la sessione, la rilettura può riportare in memoria le visite rimaste. La fine della sessione deve svuotare anche questa coda. Il client registra la pulizia prima di riusare una richiesta in corso.

I controlli sulla scheda mostrata e su quella che riceve la scrittura restano in `Show` e `Commit`. Il modello non copre il cambio di sessione nell’interfaccia. La prova in `lib/agent-incoming-session-end.test.ts` verifica il contenuto della coda in attesa della prima lettura della sessione successiva.

## WUL-973 · Rilettura dopo il cambio di scheda

La rilettura di una visita resta legata alla scelta che l’ha avviata. Se la interrompe una decisione su un’altra visita, il client rilegge l’ultima scelta al termine della scrittura. Quando «Applica» ha già riletto la coda, quella lettura basta. Uscendo dalla schermata, si annulla la rilettura avviata per la scelta.

Il controllo della scheda presentata in `Show` precede ancora il primo invio. `Commit` mantiene i controlli sulla sessione, sull’archivio e sulla versione. Il modello non rappresenta l’ordine delle risposte HTTP. Lo verifica `lib/visit-recipient-refresh-order.test.ts` anche con due cambi di scheda e una lettura periodica in corso.

## WUL-973 · Prova del gruppo e scheda scritta

Quando il client rilegge una visita dopo una risposta persa, la prova vale solo per l’unica scheda a cui il gruppo era destinato. Una scheda diversa, assente o doppia lascia l’esito incerto. La conferma nativa non accetta la ripetizione di un gruppo già registrato. `Show` e `Commit` mantengono gli stessi controlli. TLC non descrive la rilettura, verificata in `lib/agent-visit-application-receipt-loopback.test.ts`.

## WUL-973 · Esito della conferma nativa

Dopo `Commit` il riferimento restituisce `registrata` solo se il suo evento riporta mandato, medico, agente, revisione e versione scritta. Se la conferma è negata, una registrazione successiva dal Web non diventa il suo esito. Non lo diventa nemmeno la sostituzione della visita con una correzione. La lettura segue la transazione e non modifica `Show` o `Commit`. TLC non la rappresenta. La verifica `lib/agent-visit-confirmation-reference.test.ts`.
