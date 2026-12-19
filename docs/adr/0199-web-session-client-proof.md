# ADR 0199 · Prova del client per la sessione Web

Stato: Accepted il 19 novembre 2026. La decisione è inclusa nel perimetro della 0.9.1.

La sessione Web richiede una prova casuale di 256 bit oltre ai riferimenti di sessione e controllo. L’app Web la genera quando apre il documento e la invia nelle richieste API alla propria origine. GPUI conserva una prova separata per ciascuna autorità Web locale. Il server associa la prova alla coppia di sessione e controllo quando l’accesso riesce o quando una scheda già autorizzata conferma il rinnovo richiesto da una seconda. Il server conserva in memoria solo la sua impronta e la ritira insieme alla sessione.

Il proprietario Web P3 conserva il controllo su ruolo, durata, lock e logout. Il controllo della generazione dell’archivio continua a valere. Le API versionate mantengono le proprie credenziali per accesso locale e dispositivi abbinati. Per confermare o revocare un dispositivo serve la sessione Web di un amministratore locale, come previsto dall’[ADR 0010](./0010-openapi-spec-first-for-api-v1.md).

La prova vive quanto il documento Web. Fa eccezione l'accesso con il PIN transitorio: la scheda conserva già la chiave in `sessionStorage` fino al blocco, e accanto a essa conserva la prova e i due riferimenti di sessione, così una ricarica della stessa scheda resta sbloccata finché la sessione vale (WUL-931). Il blocco, il logout e un ripristino non riuscito li cancellano insieme alla chiave. Con la passphrase la chiave resta solo in memoria (ADR 0143): una scheda ricaricata mostra subito il campo della passphrase, senza dover bloccare le altre schede. In una scheda ricaricata o appena aperta il medico può anche usare «Rinnova accesso» se ha ancora una scheda sbloccata. La scheda nuova genera la propria prova. Il rinnovo autorizza una singola accettazione per dieci secondi. Il blocco o il logout ritirano tutte le prove legate alla sessione, comprese le autorizzazioni di rinnovo ancora in corso.

Per ogni rinnovo il server genera un nome di canale casuale di 256 bit. Lo restituisce alla scheda donatrice e, dopo l’accettazione, alla scheda che presenta la prova del documento e l’identificativo della stessa richiesta. Le risposte sono escluse dalla cache. Sul canale comune passano la richiesta, l’avviso che l’offerta è pronta e l’avviso di blocco. La scheda ammessa apre il canale del rinnovo e segnala di essere pronta. Solo allora la donatrice vi consegna la chiave non estraibile ed i dati della sessione. Le schede chiudono il canale dopo la consegna, al blocco o alla scadenza. La chiave dell’archivio resta nel browser. Per rinnovare fra schede dopo l’aggiornamento occorre ricaricare quelle che usano il protocollo precedente.

Dopo il riavvio del server serve accedere di nuovo. Dopo l’aggiornamento le sessioni precedenti richiedono un nuovo accesso. L’archivio conserva formato, dati e credenziali correnti.

Se la postazione usa GPUI per operazioni Web, installare server e client della stessa versione nella stessa finestra di aggiornamento. Riavviare il server e accedere di nuovo dai client in uso.

Il collaudo della 0.9.1 include il primo accesso, la lettura e la scrittura di una nota sintetica, il rinnovo fra due schede, il blocco condiviso e il nuovo accesso dopo il riavvio. Le ricevute del percorso Web identificano pacchetto, server e browser su macOS e nei guest Windows 11 ARM e Omarchy ARM.
