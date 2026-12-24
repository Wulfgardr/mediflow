# ADR 0218. Trascrivere sul Mac il dettato dell’iPhone

23 dicembre 2026 · **Accepted** · WUL-772

[ADR 0210](./0210-snapshot-locale-cifrato-mobile-e-riconciliazione.md) tiene l’audio fuori dalla copia dei pazienti sul telefono, e lì resta fuori. [ADR 0217](./0217-dettato-cifrato-su-iphone.md) decide come l’iPhone custodisce la voce. Questa decisione riguarda il tratto successivo, dal telefono al Mac dello studio.

## Decisione

`POST /api/v1/network/visit-dictation` riceve un dettato finito e restituisce il testo. `GET` sullo stesso indirizzo dice se il Mac può trascrivere, così il medico lo sa mentre prepara la visita. Il [contratto OpenAPI](../openapi/mediflow-v1.yaml) descrive formati ed errori.

**Chi può usarla.** La rotta riusa la capacità `network.compute.visit-draft`, già concessa ai dispositivi abbinati. Il permesso si allarga: prima copriva solo un calcolo ripetibile su un testo, ora comprende anche il modello della voce sul Mac. Una capacità nuova avrebbe richiesto di abbinare di nuovo ogni telefono. Abbinamento, sessione dell’operatore e ambulatorio si controllano all’arrivo e ancora prima di consegnare il testo. Un telefono revocato durante la trascrizione non riceve nulla. La richiesta non porta riferimenti al paziente: è l’iPhone a sapere a quale tappa appartiene il testo.

**Che cosa resta sul Mac.** Nulla, né audio né testo. L’audio sta nella memoria del server Web e del servizio locale della voce ([ADR 0204](./0204-servizio-locale-della-voce.md)) e nessuno dei due scrive su disco. A ogni esito la sessione della voce si scarta e il server azzera la propria copia. La risposta aspetta lo scarto per dieci secondi al massimo. Se lo scarto non riesce, il server lo ripete dopo cinque minuti. La copia che il framework tiene durante la richiesta si libera senza essere sovrascritta. Se il server Web cade a metà, il servizio della voce tiene l’audio in memoria fino alla registrazione successiva o al proprio arresto. I registri riportano solo il tipo di un errore inatteso.

**Limiti.** PCM a 16 bit, mono, 16 kHz, senza intestazione, fino a 120 secondi. La lunghezza dichiarata deve coincidere con quella ricevuta. Si trascrive un dettato per volta e un secondo aspetta, così il telefono può rimandare l’audio dopo una connessione caduta. Il terzo riceve un rifiuto. Una registrazione aperta dal Web ha la precedenza e non viene toccata. Ogni richiesta si chiude entro 180 secondi dall’ammissione, attesa compresa: 170 per aspettare il turno e trascrivere, 10 per lo scarto. Vale anche se il servizio della voce non risponde. Chi scade mentre aspetta il turno riceve subito l’errore e non apre la voce.

**Che testo arriva.** Le frasi con inizio e fine, come le ha riconosciute il motore, senza correggere farmaci o dosi e senza suggerimenti. Ogni tratto di almeno tre secondi senza parole riconosciute è dichiarato, anche quando era silenzio. Se il motore ha ricevuto meno audio di quello inviato, la rotta risponde con un errore e nessun testo parziale. Lo stesso vale se non riconosce alcuna parola. Modello assente, servizio spento, registrazione aperta e guasto hanno ciascuno il proprio codice.

Il motore restituisce i tempi delle frasi solo nella modalità della visita, che attribuisce anche le voci. La rotta la usa e scarta l’attribuzione.

## Misure

Con il motore vero e una voce sintetica, su un Mac con M5 Max: 120 secondi di dettato in 13,6 secondi al primo uso e in 8 secondi con il modello già caricato. Due dettati inviati insieme finiscono dopo 8 e 16 secondi. Dieci secondi azzerati nel mezzo sono stati dichiarati come tratto non riconosciuto. Venti secondi di silenzio o di fruscio danno l’errore «Il Mac non ha riconosciuto parole.». Un farmaco pronunciato correttamente è tornato come «Rampy»: il testo va sempre riletto. Restano da misurare i Mac meno recenti e le voci vere.

## Conseguenze

Il telefono conserva l’audio finché il medico non ha verificato la bozza, perché la risposta del Mac è l’unica copia del testo. Se il telefono si scollega, il Mac finisce la trascrizione e la butta. Per annunciare anche le frasi perse più brevi di tre secondi serve una nuova versione del programma della voce.
