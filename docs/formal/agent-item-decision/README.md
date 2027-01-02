# Decisione voce per voce di una visita

Il modello descrive le voci di una cassetta chiusa, due schede possibili e fino
a tre richieste in volo, che il server può ricevere più volte, in ritardo e in
qualunque ordine: Tieni, Correggi e Scarta su una voce
(`decideAgentVisitItem`) e l’applicazione di tutte o parte delle voci
(`applyAgentVisit`), che porta le voci scelte e quelle rinviate. Il modello astrae lo scarto come gesto singolo. I test SQLite verificano anche lo scarto contestuale e l’impronta per gruppo. La
revoca dell’agente o la scadenza della sessione chiudono l’ammissione. Il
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
