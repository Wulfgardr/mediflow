# ADR 0217. Dettare una nota offline su iPhone

22 dicembre 2026 · **Accepted** · WUL-772

La decisione del 22 dicembre modifica [ADR 0210](./0210-snapshot-locale-cifrato-mobile-e-riconciliazione.md) solo per il dettato avviato dal medico dopo una visita. L’iPhone conserva la voce in un archivio separato dalla copia dei pazienti. Ogni dettato appartiene alla tappa scelta tramite un identificativo casuale che resta valido se cambia l’ordine del giro.

Il telefono registra fino a 120 secondi in PCM mono a 16 kHz e 16 bit. Ogni due secondi salva un blocco numerato con AES-256-GCM. Al termine salva anche la frazione finale. Ogni dettato ha una chiave casuale distinta nel Portachiavi del solo dispositivo, con codice e verifica della presenza dell’utente. File e cartelle hanno protezione completa e sono esclusi dai backup. Una telefonata o il blocco del telefono interrompono l’ascolto. Alla riapertura si verifica l’accesso locale e si indica fino a dove è arrivato il salvataggio. La parte ancora in memoria può andare persa. Ogni intervallo mancante o alterato va segnalato anche nel testo.

Alla verifica della bozza sul Mac abbinato, allo scarto o dopo 24 ore dall’inizio, vale il primo evento, l’app distrugge la chiave e rimuove i blocchi. Se il telefono è spento, bloccato o l’app è sospesa, la cancellazione all’ora esatta non è garantita. L’app controlla la scadenza prima dell’uso e riprende la rimozione appena possibile. Una tappa senza testo verificato resta incompleta.

Nello stesso avvio valgono 24 ore di tempo continuo, compreso il riposo. L’ora impostata sul telefono può cambiare in entrambe le direzioni. Un contatore continuo inferiore all’ultima misura segnala un riavvio. In quel caso si aggiunge al tempo già consumato la differenza fra le ore di sistema, contando almeno il tempo trascorso dal nuovo avvio. Si riparte con il solo residuo. Se l’ora è arretrata, la durata dello spegnimento può sfuggire al conteggio. Senza un identificativo pubblico dell’avvio, un riavvio può anche passare inosservato se il nuovo contatore ha già superato l’ultima misura. In entrambi i casi la conservazione reale può superare 24 ore.

Per ogni tappa il registro protetto, escluso dai backup, conserva solo gli identificativi casuali del dettato e della tappa, l’ora e l’esito fino alla revoca. La scadenza, lo scarto o la perdita della chiave registrati prevalgono su una chiave rimasta dopo un errore. Per un dettato in attesa fa fede il Portachiavi. Se la voce sparisce, resta l’esito di chiave persa e si eliminano i blocchi orfani. Una voce con campioni confermati e senza ricevuta ricostruisce la ricevuta. Un avvio senza campioni non lascia un dettato.

Dopo due secondi senza campioni o se cambia la configurazione del motore, la registrazione risulta interrotta. Lo stop volontario include circa 200 millisecondi di coda, sempre entro il limite. Il raggiungimento dei due minuti e gli intervalli mancanti hanno esiti distinti.

Alla revoca, alla perdita dell’abbinamento o al cambio di contesto si chiude l’accesso e si eliminano chiavi e registrazioni, ritentando dopo un errore. Una revoca remota ha effetto appena il telefono ne viene a conoscenza. La sola assenza di rete lascia valido l’abbinamento.

Sul Mac l’audio resta in memoria durante la trascrizione secondo [ADR 0204](./0204-servizio-locale-della-voce.md) e [ADR 0208](./0208-modello-della-voce-da-launcher-e-web.md). Nessun addestramento. Il medico rivede il testo e conferma ogni scrittura clinica.
