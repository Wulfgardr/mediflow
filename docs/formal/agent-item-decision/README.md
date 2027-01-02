# Decisione voce per voce di una visita

Il modello descrive le voci di una cassetta chiusa, due schede possibili e fino
a tre richieste in volo, che il server può ricevere più volte, in ritardo e in
qualunque ordine: Tieni, Correggi e Scarta su una voce
(`decideAgentVisitItem`) e l’applicazione di tutte o parte delle voci
(`applyAgentVisit`), che porta le voci scelte e quelle rinviate. Il modello astrae lo scarto come gesto singolo. I test SQLite verificano anche lo scarto contestuale e l’impronta per gruppo. `Revoke` chiude
l’ammissione e rappresenta la sessione scaduta o non più legata all’archivio. Scollegare l’agente dopo il deposito non
la chiude, il medico può ancora decidere. Il
modello parte da una cassetta già autorizzata alla chiusura. Ogni
consegna è una transazione `immediate` di SQLite, per questo nel modello è un
passo solo.

| Passaggio | Codice |
| --- | --- |
| Ammissione (sessione, archivio, autorità al deposito e agente) | `admittedCassette` in `lib/agent-visit-application.ts` e `agentCassetteReviewStatus` in `lib/agent-cassette-store.ts` |
| Voce ancora da decidere, ripetizione con ricevuta | `decideAgentVisitItem`, ricerca di `agent.item.applied` e `agent.item.discarded` |
| Una sola scheda per visita | `requireRegisteredRecipient` in `decideAgentVisitItem` e `commitAgentVisit` |
| Chiusura applicata o decisa | `visitDecisionState`, `closeDecidedVisit` |
| Esito letto dalla chat, con gli stessi conteggi | `visitDecisions` e `agentVisitOutcome` |
| Voci scelte e rinviate coprono esattamente le pendenti | `commitAgentVisit`, insieme `pending` |

Le guardie sono costanti del modello. Con TLC 1.7.4, dalla cartella del modello:

```sh
java -cp "$TLA_JAR" tlc2.TLC -config MC.cfg ItemDecision.tla
```

Il comando generale è `npm run verify:formal-models`: controlla le impronte di
`coverage.json`, esegue il modello, le quattro mutazioni della tabella e il
testimone `ReachPartial`, poi toglie dal codice il controllo della scheda in
`decideAgentVisitItem` e richiede che la prova della seconda scheda fallisca.

Il 25/11/2026 TLC ha esplorato 5.516 stati distinti senza violazioni.
Mettendo a `FALSE` una guardia per volta:

| Guardia tolta | Regola violata |
| --- | --- |
| `CheckPending` | `OnceWritten` |
| `CheckAdmission` | `DeniedChangesNothing` |
| `CheckRecipient` | `OneRecipient` |
| `CheckComplete` | `AppliedMeansAllKept` |

Falsificare `ReachPartial` ha mostrato una visita chiusa come decisa con una
voce tenuta e una scartata, quindi lo stato è raggiungibile.

Le stesse mutazioni sul codice fanno fallire le prove di
`lib/agent-visit-item-decision.test.ts`: senza la ricerca della decisione
precedente cade la prova della richiesta ripetuta, senza il controllo della
scheda quella della seconda scheda, senza l'ammissione quella delle richieste
negate, senza la distinzione fra applicata e decisa le due prove della visita
decisa in parte, e senza le voci scartate fuori dall'insieme `pending` la prova
di «Applica la visita» dopo uno scarto.

Il modello non descrive l'identità della prima scheda: il server non legge il
codice fiscale cifrato e la verifica resta nel browser sbloccato (ADR 0190).

## Raccordo WUL-1006. Prova di lettura dei campi cifrati

Nella stessa transazione `immediate`, dopo il controllo di versione della scheda, `decideAgentVisitItem` e `applyAgentVisit` rifiutano con 409 una diagnosi o un'esenzione che sostituirebbe un campo cifrato senza l'impronta dell'involucro letto (`lib/locked-field-read-proof.ts`). È un diniego senza effetti, come una scheda cambiata: voci, scheda e audit restano invariati e la consegna successiva vede lo stesso stato.

## Raccordo WUL-973: esito letto dalla chat

`visitDecisionState` ricava lo stato da `visitDecisions`, la stessa conta che `agentVisitOutcome` restituisce all'agente. `pending`, `partial`, `applied` e `decided` mantengono il significato del modello. La lettura non scrive e avviene in una transazione `immediate`, quindi non vede una decisione a metà.

Gli eventi letti sono quelli legati al mandato della cassetta. Dopo il ripristino di una copia, un nuovo deposito con gli stessi identificativi parte da `pending`. Una voce tenuta ma già in scheda resta decisa: lo stato non cambia, solo il conteggio `registrate` la esclude e `giaInScheda` la conta. Se un evento non porta il segno `written` o `already_in_record`, i conteggi mancano e lo stato resta lo stesso.

Una voce già in scheda si decide solo se il medico l'ha vista così. Se la scheda è cambiata, `admitAgentPatient` rifiuta con 412 prima di ogni scrittura: voci, scheda e audit restano invariati. È un diniego in più, come quello per la versione della scheda.

## Raccordo WUL-973: gli esami si decidono uno alla volta

`commitAgentVisit` rifiuta con 409 un gruppo nuovo che scrive un’osservazione, prima della scheda nuova e di ogni voce. Il gruppo può rinviarla o scartarla. Dopo, `decideAgentVisitItem` la tiene, la corregge o la scarta. La ripetizione di un gruppo già registrato restituisce la sua ricevuta senza scrivere.

Per il modello è un raffinamento. `DeliverVisit` tratta le voci allo stesso modo e ammette anche il gruppo con l’esame, che il codice respinge senza effetti. Il codice compie quindi meno passi e le regole sugli stati restano valide. Uno scarto contestuale equivale a `DeliverItem` con `discard` seguito, se ci sono voci da scrivere, da `DeliverVisit`.

La prova «ItemDecision: da ogni stato…» in `lib/agent-visit-item-decision.test.ts` parte da una visita con una terapia e un esame, visita gli stati raggiungibili su SQLite e consegna da ciascuno tutti i gesti singoli e tutti i gruppi, verso due schede. Un secondo giro aggiunge una voce che resta in attesa: con due voci la seconda scrittura chiude la visita, e `closeDecidedVisit` respinge comunque due schede, nascondendo la mancanza di `requireRegisteredRecipient`. Ogni esito deve coincidere con il passo del modello, trascritto nella prova, salvo il gruppo che scrive l’esame, che non deve cambiare nulla. Ogni consegna accolta viene ripetuta. Le richieste usano la versione corrente della scheda. Le versioni superate e l’ammissione negata hanno prove proprie.

TLC non controlla che l’esame richieda il gesto singolo, perché il modello non distingue i tipi di voce. Non descrive nemmeno la versione della scheda conservata nella ricevuta, la sua impronta, la creazione della scheda o l’esito incerto mostrato dal client. Queste regole sono verificate solo dalle prove eseguibili in `lib/agent-visit-application.test.ts`, `lib/agent-visit-without-code.test.ts` e `lib/agent-incoming.test.ts`.

## Raccordo WUL-973: una prova sola per ogni gruppo

La visita offre la prova di un gruppo solo se operazione e impronta appartengono a un unico evento riuscito, con conteggio e versione validi. Se l’evento è doppio o incoerente, la ripetizione riceve un 409 `unverified` e non scrive. Nel modello la ripetizione di un gruppo registrato lascia invariato lo stato, quindi il diniego non aggiunge passi.

Dopo una risposta persa il client conferma il gruppo solo se la rilettura riporta la stessa scheda, le voci applicate, gli scarti, il conteggio e la versione attesa. Altrimenti l’esito resta incerto e non parte un altro invio. TLC non rappresenta eventi doppi, conteggi o riletture. Li verificano `lib/agent-visit-application-certain-receipt.test.ts` e `lib/agent-visit-application-receipt-loopback.test.ts`.

## Raccordo WUL-973: il riferimento di una conferma

`agentVisitOutcome` legge l’esito aggregato dall’identificativo della visita, con i conteggi di `visitDecisions`. Il riferimento di una conferma riceve quell’esito solo con la prova completa della propria scrittura. Dopo un diniego resta `in_attesa` finché nessuna voce è decisa, poi diventa `da_verificare`. Se la visita è sostituita o incompleta, lo riporta solo l’identificativo della visita e il riferimento resta `da_verificare`. Lo resta anche se i metadati dell’evento non sono JSON valido. La lettura non scrive e non aggiunge passi al modello. TLC non distingue i due riferimenti. Lo verifica `lib/agent-visit-confirmation-reference.test.ts`.

## Provenienza clinica

Le due voci rappresentano una diagnosi e un’allergia. PendingUntouched controlla che una voce rinviata rimanga senza scrittura e senza decisione. La scelta esplicita del sospetto è verificata nel client, prima di SendVisit. Il server riceve solo liste cifrate.

## Raccordo WUL-852: omonimi nella nuova scheda

Il rifiuto per un omonimo non dichiarato precede l’inserimento della scheda e ogni scrittura di voce, nella stessa transazione `immediate`. Per il modello è una consegna negata senza effetti; la richiesta successiva, con la dichiarazione del medico, parte dallo stesso stato. La dichiarazione vale per la versione della scheda che il medico ha visto; una versione diversa produce lo stesso rifiuto.

## Raccordo WUL-852: soli scarti dopo una voce registrata

`commitAgentVisit` accetta un piano senza voci da scrivere quando la visita ha già una voce registrata e ogni voce del piano è uno scarto. Per il modello equivale a scartare le voci una alla volta: decide solo quelle ancora aperte, nella stessa transazione, e la richiesta ripetuta restituisce la stessa ricevuta. La scheda e la sua versione non cambiano.

## Raccordo WUL-852: nuova scheda senza codice

`commitAgentVisit` ammette una nuova scheda senza codice fiscale solo con la nascita, esatta o stimata. Il rifiuto precede ogni scrittura, nella stessa transazione. La ripetizione dopo una risposta persa è la richiesta duplicata del modello: stessa impronta, stessa ricevuta, nessuna scrittura.

## Identità dopo la prima voce

Dopo una prima registrazione, la scheda di destinazione resta la stessa. Se cambia un dato di identità, il medico deve controllare di nuovo la persona prima di tenere le altre voci. Una nuova richiesta che si limita ad aggiornare `expectedVersion` viene respinta. Un recapito cambiato da solo consente di proseguire.

Se manca un evento del registro o non si sa che cosa è cambiato, `visitRegistration` segnala una lacuna (`gap`). Senza codice iniziale il medico può confermare di nuovo la stessa scheda. Se invece c’era un codice, `requireRegisteredRecipient` rifiuta la scrittura anche con una nuova conferma e un codice attuale identico. Il modello distingue i due stati iniziali. La prima assegnazione di un codice a una scheda che ne era priva resta fuori dal modello.

Il modello [PartialRecipient](partial/PartialRecipient.tla) parte dalla prima voce registrata, con una sola scheda. `Change` distingue le modifiche d’identità, un buco nella sequenza delle versioni, altri aggiornamenti e la sostituzione o il ripristino del codice. `Reread` rilegge la versione. `Review` rappresenta la verifica della persona su quella versione. `Deliver` consegna una richiesta nuova per una voce o per il resto della visita. Il modello principale tratta ripetizioni, scarti e schede diverse.

TLC esplora fino a due modifiche. Togliendo a turno i controlli su versione, identità, sequenza, codice e continuità del registro con codice, viola rispettivamente `CurrentPlan`, `ReviewedIdentity`, `ReviewedGap`, `SameCode` e `CodedHistory`. I testimoni raggiungono la consegna dopo una conferma aggiornata, dopo una modifica estranea all’identità, al ritorno al codice iniziale e dopo la nuova scelta senza codice con una lacuna. Le prove eseguibili in `lib/visit-recipient-identity.test.ts` verificano il rifiuto senza scritture sia per una voce sia per il gruppo. Anche con entrambe le versioni aggiornate il server respinge un codice diverso da quello confermato.

`recipientCheck` deriva dagli eventi successivi alla prima registrazione o all’ultima voce confermata. Per i nuovi aggiornamenti il registro indica i campi d’identità effettivamente cambiati nel database. Dopo una conferma valida il client può proseguire usando la versione restituita dalla propria scrittura. Il ripristino della scheda richiede la stessa continuità degli eventi. Il ripristino dell’intero archivio cambia la generazione e lascia la visita in sola lettura.

Senza codice il medico può scegliere di nuovo la stessa scheda. Con un codice vale quello confermato, comprese le correzioni alla creazione. La cronologia dei codici resta sul server. Il client restituisce in `recipientCheckedAt` la versione sulla quale ha verificato la persona. Questo campo impedisce il riuso di una scelta superata nell’interfaccia e nei client precedenti. Un client modificato può dichiarare la versione senza che il medico abbia compiuto il gesto.

## WUL-973 · Visite in coda a fine sessione

Quando «Applica» riceve una risposta a coda chiusa, la visita rimasta può tornare in memoria. A fine sessione il client svuota la coda anche se due richieste di aggiornamento hanno condiviso la lettura iniziale.

L’ordine delle sottoscrizioni nel client non cambia le decisioni sulle voci, il numero di invii o le scritture registrate. Il modello non rappresenta il ciclo di vita del pannello. In `lib/agent-incoming-session-end.test.ts` tre ordini di risposta, chiusura e riapertura producono ciascuno un solo invio e una sola nota sulla scheda scelta.

## WUL-973 · Rilettura dopo il cambio di scheda

Una decisione su una voce può interrompere la rilettura di un’altra visita. Al termine della decisione il client riprende la lettura della scheda selezionata. Il rifiuto della decisione e l’assenza di una risposta restano distinti. La ripresa non ripete la decisione.

Il modello conta le consegne, le scritture e gli eventi di audit. La ripresa di una lettura non aggiunge una consegna. L’ordine delle risposte nel client è verificato separatamente in `lib/visit-recipient-refresh-order.test.ts`.
