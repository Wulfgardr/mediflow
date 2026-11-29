# Rilettura di una riga di importazione incerta

Dopo un timeout, una lettura può precedere il commit del primo invio. Il controller conserva l’identificativo della riga e ferma la coda. Quando la scheda compare sia nella lista sia nella rilettura individuale dello stesso ambulatorio, la ricevuta può passare da sconosciuta a confermata.

`PatientImportReconciliation.tla` modella due righe in ordine, la conferma del batch, l’invio, il timeout, la sospensione e la ripresa della ricevuta. L’effetto sul server può avvenire anche dopo una lettura assente. `NoSecondSend` conta gli invii per riga. Il mutante che riabilita l’invio dopo l’assenza produce un controesempio. Il testimone raggiunge una scheda comparsa dopo la lettura assente e poi confermata.

Il test in `lib/patient-bulk-import-session.test.ts` passa per il controller reale e due sue istanze successive con lo stesso store. Misura le chiamate alla porta di creazione, simula il commit tardivo e verifica che la seconda riga rimanga in attesa. La prova riguarda una ricevuta conservata nello stesso documento, con operatore e ambulatorio costanti. La durata dello store dopo la chiusura del browser e il comportamento del server HTTP sono fuori perimetro.

Per l’atto esterno, il [modello di operazione locale](../local-operation/README.md) separa la scrittura del marker dal dispatch. Il comando generale esegue il modello, i mutanti che consentono la preparazione con esito incerto o il dispatch prima del marker e un testimone di atto automatico concluso. I test del servizio contano le chiamate all’adapter dopo un riavvio e dopo la riconciliazione. Il modello limita a uno il numero di dispatch automatici. Il conteggio indipendente nell’adapter verifica quel limite sul codice.
