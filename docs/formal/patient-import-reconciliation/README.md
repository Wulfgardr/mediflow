# Rilettura di una riga di importazione incerta

Dopo un timeout, una lettura può precedere il commit del primo invio. Il controller conserva l’identificativo della riga e ferma la coda. Quando la scheda compare sia nella lista sia nella rilettura individuale dello stesso ambulatorio, la ricevuta può passare da sconosciuta a confermata.

`PatientImportReconciliation.tla` modella due righe in ordine, la conferma del batch, l’invio, il timeout, la sospensione e la ripresa della ricevuta. L’effetto sul server può avvenire anche dopo una lettura assente. `NoSecondSend` conta gli invii per riga. Il mutante che riabilita l’invio dopo l’assenza produce un controesempio. Il testimone raggiunge una scheda comparsa dopo la lettura assente e poi confermata.

Il test in `lib/patient-bulk-import-session.test.ts` passa per il controller reale e due sue istanze successive con lo stesso store. Misura le chiamate alla porta di creazione, simula il commit tardivo e verifica che la seconda riga rimanga in attesa. La prova riguarda una ricevuta conservata nello stesso documento, con operatore e ambulatorio costanti. La durata dello store dopo la chiusura del browser e il comportamento del server HTTP sono fuori perimetro.
