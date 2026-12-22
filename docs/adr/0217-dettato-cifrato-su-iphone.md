# ADR 0217. Dettare una nota offline su iPhone

22 dicembre 2026 · **Accepted** · WUL-772

La decisione del 22 dicembre modifica [ADR 0210](./0210-snapshot-locale-cifrato-mobile-e-riconciliazione.md) solo per il dettato avviato dal medico dopo una visita. L’iPhone conserva la voce in un archivio separato dalla copia dei pazienti. Ogni dettato appartiene alla tappa scelta tramite un identificativo casuale che resta valido se cambia l’ordine del giro.

Il telefono registra fino a 120 secondi in PCM mono a 16 kHz e 16 bit. Ogni due secondi salva un blocco numerato con AES-256-GCM. Al termine salva anche la frazione finale. Ogni dettato ha una chiave casuale distinta nel Portachiavi del solo dispositivo, con codice e verifica della presenza dell’utente. File e cartelle hanno protezione completa e sono esclusi dai backup. Una telefonata o il blocco del telefono interrompono l’ascolto. Alla riapertura si verifica l’accesso locale e si indica fino a dove è arrivato il salvataggio. La parte ancora in memoria può andare persa. Ogni intervallo mancante o alterato va segnalato anche nel testo.

Alla verifica della bozza sul Mac abbinato, allo scarto o dopo 24 ore dall’inizio, vale il primo evento, l’app distrugge la chiave e rimuove i blocchi. Se il telefono è spento, bloccato o l’app è sospesa, la cancellazione all’ora esatta non è garantita. L’app controlla la scadenza prima dell’uso e riprende la rimozione appena possibile. Una tappa senza testo verificato resta incompleta.

A ogni misura, l’app aggiunge il maggiore fra due intervalli. Il primo è il tempo continuo dall’ultima misura, compreso il riposo, oppure il tempo dal nuovo avvio se il contatore è sceso. Il secondo è la differenza fra le ore di sistema. Un salto in avanti può far scadere il dettato prima. Se tra due misure il telefono si riavvia e l’ora arretra, il tempo effettivo può essere sottostimato.

Il registro protetto ed escluso dai backup conserva gli identificativi casuali della tappa e del dettato, l’ora, l’esito e la scadenza della ricevuta. Le ricevute concluse si eliminano sette giorni dopo l’inizio del dettato, con lo stesso orologio, oppure alla revoca. La scadenza, lo scarto e la perdita della chiave prevalgono su una chiave rimasta dopo un errore. Uno scarto in sospeso resta registrato separatamente fino alla rimozione. Se il registro è indecifrabile l’app ricostruisce le ricevute dalle voci del Portachiavi. Gli esiti già conclusi possono andare persi. Gli errori di accesso fermano la lettura. Prima di dichiarare persa una chiave assente dall’elenco l’app controlla la singola voce. Una voce corrotta viene rimossa singolarmente. Un avvio senza campioni non lascia un dettato.

Dopo due secondi senza campioni, con soli campioni a zero o se cambia la configurazione del motore, la registrazione risulta interrotta. Dopo Stop l’app aspetta il primo blocco di campioni successivo al gesto per un massimo di 600 millisecondi. Se non arriva, segnala la perdita dell’audio. Se interviene il blocco del telefono, l’app prova a salvare il frammento ricevuto prima di chiudere l’archivio. La protezione dei dati può già impedirne la scrittura. Al recupero gli intervalli mancanti accompagnano l’esito del dettato, concluso, interrotto o giunto al limite.

Alla revoca, alla perdita dell’abbinamento o al cambio di contesto si chiude l’accesso e si eliminano chiavi e registrazioni, ritentando dopo un errore. Una revoca remota ha effetto appena il telefono ne viene a conoscenza. La sola assenza di rete lascia valido l’abbinamento.

Sul Mac l’audio resta in memoria durante la trascrizione secondo [ADR 0204](./0204-servizio-locale-della-voce.md) e [ADR 0208](./0208-modello-della-voce-da-launcher-e-web.md). Nessun addestramento. Il medico rivede il testo e conferma ogni scrittura clinica.
