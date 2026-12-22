# ADR 0217. Dettare una nota offline su iPhone

22 dicembre 2026 · **Accepted** · WUL-772

La decisione del 22 dicembre modifica [ADR 0210](./0210-snapshot-locale-cifrato-mobile-e-riconciliazione.md) solo per il dettato avviato dal medico dopo una visita. L’iPhone conserva la voce in un archivio separato dalla copia dei pazienti. Ogni dettato appartiene alla tappa scelta tramite un identificativo casuale che resta valido se cambia l’ordine del giro.

Il telefono registra fino a 120 secondi in PCM mono a 16 kHz e 16 bit. Ogni due secondi salva un blocco numerato con AES-256-GCM. Al termine salva anche la frazione finale. Ogni dettato ha una chiave casuale distinta nel Portachiavi del solo dispositivo, con codice e verifica della presenza dell’utente. File e cartelle hanno protezione completa e sono esclusi dai backup. Una telefonata o il blocco del telefono interrompono l’ascolto. Alla riapertura si verifica l’accesso locale e si indica fino a dove è arrivato il salvataggio. La parte ancora in memoria può andare persa. Ogni intervallo mancante o alterato va segnalato anche nel testo.

Alla verifica della bozza sul Mac abbinato, allo scarto o dopo 24 ore dall’inizio, vale il primo evento, l’app distrugge la chiave e rimuove i blocchi. Un arretramento rilevato dell’orologio blocca l’accesso. Se il telefono è spento, bloccato o l’app è sospesa, la cancellazione all’ora esatta non è garantita. L’app controlla la scadenza prima dell’uso e riprende la rimozione appena possibile. Una tappa senza testo verificato resta incompleta.

Alla revoca, alla perdita dell’abbinamento o al cambio di contesto si chiude l’accesso e si eliminano chiavi e registrazioni, ritentando dopo un errore. Una revoca remota ha effetto appena il telefono ne viene a conoscenza. La sola assenza di rete lascia valido l’abbinamento.

Sul Mac l’audio resta in memoria durante la trascrizione secondo [ADR 0204](./0204-servizio-locale-della-voce.md) e [ADR 0208](./0208-modello-della-voce-da-launcher-e-web.md). Nessun addestramento. Il medico rivede il testo e conferma ogni scrittura clinica.
