# ADR 0144: generazione dell’archivio e sostituzione Web gestita

Date: 2026-10-11

Status: Accepted — implementazione Web 0.9.0; qualifica delle altre piattaforme separata

## Problema

C15 / [WUL-730](https://linear.app/wulfgardr/issue/WUL-730), criteri 4 e 5:
un’operazione che ha letto l’archivio A non deve scrivere nell’archivio B,
anche quando identificativi e versioni delle righe coincidono. Ritirare solo
le sessioni non basta: una scheda vecchia può ereditare il cookie nuovo da
un’altra scheda, e una richiesta può aver già superato l’autenticazione.
Il repair fisico deve inoltre impedire che un processo conservi handle o
continuazioni asincrone sul file sostituito.

## Decisione

### Generazione e autorità

`archive_generation` contiene una sola UUID casuale. Non è un dato clinico,
non contiene credenziali e non è esportata nel backup. Lo schema passa alla
versione 3. Il ripristino logico la ruota nella stessa transazione IMMEDIATE
delle scritture distruttive; il repair e l’adozione legacy la ruotano nella
copia preparata, prima del seal del journal. La sorgente resta intatta.

Le sessioni Web conservano il legame durevole in `archive_session_generations`
(hash dell’identificativo, generazione e scadenza), senza cambiare la forma
dell’owner di autenticazione. Le sessioni native catturano la generazione
nell’adattatore host; i grant di pairing la conservano nel loro stato.
L’autenticazione rifiuta un legame diverso dall’archivio corrente. Il restore
ritira anche le sessioni native in memoria. Un client abbinato deve ripetere
abbinamento e sincronizzazione; l’interfaccia lo dichiara prima del restore.

La generazione della sessione si cattura **prima** degli await della richiesta.
Il writer audit obbligatorio la verifica dentro la stessa transazione della
modifica clinica: una divergenza causa rollback e `409 ARCHIVE_REPLACED`.
Non si sostituisce mai una generazione vecchia con quella appena riletta.

Anche setup, adozione, cambio e recupero delle credenziali catturano la
generazione prima delle attese e la confrontano nella transazione CAS. Un
utente con lo stesso ID e le stesse credenziali nell’archivio B non eredita
l’operazione iniziata su A.

### Schede Web e richieste già avviate

Check, login e setup espongono la generazione. Il documento Web la fissa alla
prima osservazione e non la aggiorna in place: un cambiamento scarta lo stato
e forza il reload. Anche le richieste Web mutanti dichiarano
`x-mediflow-archive-generation`, stampata dal trasporto comune con il valore
fissato dal documento. Dopo autenticazione e scope, il server confronta
intestazione, legame della sessione e archivio. Così una scheda A con il nuovo
cookie B riceve 409, anche prima che il polling osservi il cambiamento.

Le factory opache mantengono autenticazione e autorità canoniche: un contesto
asincrono trasporta soltanto la generazione della richiesta; l’ammissione
esistente verifica il legame prima di pubblicare capability o inviare dati.
Il controllo viene ripetuto nella transazione clinica. Non è introdotto un
secondo resolver di identità e non cambia il contratto wire dei client nativi.

### Proprietario del processo Web per il repair fisico

Il supervisor esistente espone `--maintenance-web` (`npm run maintenance:web`)
per il runtime standalone di produzione. Non cambia `npm run dev` né i
launcher di sviluppo. Il proprietario mantiene il lease SQLite del figlio;
il figlio Node 24 non ha il permesso di creare subprocessi. In questa modalità
i helper che richiedono processi figli non sono disponibili. Non esiste un
listener di comandi: il canale IPC privato ammette solo il repair legacy con
UUID della richiesta e generazione attesa, senza percorsi o comandi arbitrari.

Il proprietario copia e valida la sorgente fissa `medical.db` in una directory
isolata mentre A continua a funzionare. Una sorgente assente o non valida è
rifiutata senza arrestare A. Per una copia valida: pubblica l’intent, ferma il
figlio posseduto, attende il suo evento terminale `close`, chiude handle e lease,
attende gli altri partecipanti e solo allora esegue lo swap con il journal
esistente. Riavvia il figlio dopo il commit, verificabile da `auth/check`.
Una richiesta accettata (202) non è un repair riuscito: l’interfaccia distingue
esito committed, rejected e risultato ancora non confermato tramite request ID.

Un errore dopo l’arresto conserva intent e copie e richiede recupero esplicito;
non riavvia automaticamente A o B e non elimina record in base a PID o età.
Le regole di ammissione e recovery restano quelle dell’[ADR 0142](0142-sqlite-maintenance-admission.md).

### Writer che non usano l’audit clinico comune

| Percorso | Confine per il cambio archivio |
| --- | --- |
| `system/migrate` | Generazione catturata prima della decifratura asincrona e verificata nella transazione di aggiornamento. Il contratto audit preesistente non viene ampliato qui. |
| `physician-review-command` | Confronto esplicito nella transazione IMMEDIATE che scrive stato, audit e replay. |
| SOAP headless e transizioni checkup | Rivalidazione dell’owner di sessione/selezione dentro il commit; la sessione è vincolata alla generazione. |
| Backfill documentale CLI | Dry-run con lease read-only; apply esclusivo offline sotto intent per l’intero backup, letture asincrone e scritture. Un lease attivo impedisce anche il backup. |
| Store envelope/replay di review e link paziente | Primitive sincrone senza composizione Web esposta; non costituiscono un’API autonoma. |
| Bootstrap, reset, cataloghi e impostazioni | Confini operativi, non riprese cliniche da uno snapshot paziente; bootstrap ammesso, richieste Web protette dal documento corrente. Il reset degli account ruota la generazione nella propria transazione (sezione sotto). |

## Alternative scartate e limiti

Solo logout non chiude richieste in attesa né schede con cookie condiviso.
Una chiave in `settings` sarebbe scrivibile dall’API generica. Un lock soltanto
nel route non chiude handle e continuazioni del processo. Perciò il repair
senza proprietario gestito rimane indisponibile, non viene degradato a uno swap
online. La qualifica dei client nativi e dei filesystem Windows/Linux resta
separata; questi controlli non dichiarano parità, resistenza a power loss o
recupero completo delle chiavi.

## Verifica

Fixture sintetiche con SQLite reale provano A→B a identico ID/versione durante
l’attesa del body, rollback senza dati o audit, scheda A con cookie B rifiutata,
nuova sessione/documento B ammessi, revoca pairing e latch Web che non promuove
la vecchia scheda. Il supervisor viene provato con figlio reale: ingresso
concorrente, rifiuto della sorgente prima dello stop, stop terminale prima dello
swap e errore post-stop senza riavvio automatico. Il percorso operativo passa
anche da Next standalone, setup, repair accettato, riavvio e nuovo archivio.


## Backup completo cifrato e recupero offline

L’esportazione portabile `.mediflow` resta distinta: non esporta account e
involucri delle chiavi e mantiene il blocco sui comandi durevoli. Il backup
completo `.mediflow-recovery` conserva invece **tutte le tabelle SQLite**, senza
un registro di collezioni: account, involucri, impostazioni, ledger e audit
originale compresi. Non copia token locali, configurazioni o file esterni a
SQLite. La directory di lavoro e quella di recupero devono stare su un volume
cifrato; l’artefatto scaricato è cifrato separatamente.

Un amministratore Web sbloccato con passphrase richiede una copia consistente
con `VACUUM INTO`, sotto l’ammissione del processo esistente. La copia isolata
è verificata e restituita solo al browser same-origin autenticato, con
`no-store`; non viene offerta come download in chiaro. La directory temporanea
sta accanto all’archivio ed è rimossa prima della risposta. Il browser genera una
chiave AES-256 casuale per il backup, cifra la copia e avvolge quella chiave
con la master key residente **senza esportarla**. La chiave clinica non arriva
al server Web. Un cambio di autorità durante gli await annulla il download.

Il formato v1 è binario e limitato a 256 MiB di SQLite. Il prefisso `MDFREC01`
(8 byte) è seguito da nonce casuale di wrapping (12), chiave avvolta con tag
(48), nonce casuale del contenuto (12) e contenuto cifrato con tag (almeno 116).
Entrambi usano AES-256-GCM con tag da 128 bit. Il wrapping usa l’AAD
`mediflow.recovery-backup.key.v1`; il contenuto autentica tutti gli 80 byte
dell’intestazione. Non ci sono nome utente, kit o metadati clinici in chiaro.
Il kit resta un file separato; la chiave cartacea non viene salvata nel backup.

Il recupero canonico è una CLI **offline**, non un endpoint anonimo: legge la
chiave da terminale senza eco, mai da argomenti, variabili d’ambiente o log.
Solo quel processo dedicato recupera temporaneamente la master key in memoria.
Autenticità, limite, integrità SQLite, schema corrente completo, relazioni e
corrispondenza del kit all’account amministratore nello snapshot sono verificati
prima dell’apertura mutante della destinazione. Un kit di un’altra rotazione
è rifiutato: va conservato il kit corrispondente a ciascun backup.

La destinazione deve essere assente oppure un archivio inizializzato senza
alcuna riga, eccetto la generazione. Un `local-api-token` già presente o un
override `MEDIFLOW_LOCAL_API_TOKEN` fanno rifiutare il recupero: non devono
ereditare autorità sui dati ripristinati. Non vanno ricopiati o riutilizzati
all’avvio successivo. Dopo la nuova verifica sotto ammissione
esclusiva, il recupero riusa lo swap con journal: nessun secondo owner o motore
di ripristino. La copia preparata ruota la generazione e elimina i legami delle
sessioni; i processi devono essere chiusi e i dispositivi riabbinati. Ledger e
audit restano byte per byte nei loro valori; i comandi non vengono rieseguiti.
Il recupero della passphrase successivo usa il percorso dell’ADR 0143.

Il lease impedisce la doppia autorità **locale sullo stesso archivio**, non la
riaccensione di una copia su un altro computer. L’operatore deve ritirare
l’installazione sorgente prima di lavorare su quella recuperata; la CLI richiede
questa conferma. Non è una prevenzione tecnica dei cloni remoti. La UI distingue
backup creato, autenticità della cifratura verificata e ripristino provato.

## Reset degli account con giornale e ricevuta

Aggiornamento del 3 novembre 2026. Fino a qui il reset della Zona pericolo
eliminava gli account con una sola `DELETE` e non lasciava traccia: dopo un
crash nessuno poteva dire se il reset fosse avvenuto, e gli involucri della
chiave degli account eliminati andavano persi senza copia.

Il reset resta nel processo Web e non sostituisce il file: modifica righe,
quindi il punto di non ritorno è una transazione SQLite IMMEDIATE, che SQLite
rende atomica anche dopo `kill -9`. Uno scambio di file richiederebbe il
proprietario gestito descritto sopra e non aggiungerebbe garanzie. L'ordine è:

1. `medical.db.reset-journal/<id>/intent.json`, scritto in esclusiva e
   sincronizzato con la directory prima di toccare l'archivio: identificativo,
   PID, data, generazione di partenza.
2. Copia `VACUUM INTO` della connessione stessa in `previous.db.partial`
   (`0600` dal primo byte), sincronizzata e pubblicata come `previous.db`;
   l'impronta va in `preserved.json`.
3. Transazione con `synchronous = FULL`: rifiuta se un'altra connessione ha
   scritto dopo la copia (`data_version`), elimina `users` e i legami di
   sessione, ruota la generazione e inserisce la ricevuta in `settings` con il
   prefisso delle ricevute di ripristino, già escluso dagli scrittori generici.
4. `outcome.json` dopo il commit. Le capability delle sessioni Web e native
   seguono l'ordine precedente.

All'apertura `openDbServer` riconcilia ogni intento senza esito il cui processo
non è più vivo, decidendo solo dalla ricevuta dentro l'archivio: presente vuol
dire completato, assente vuol dire annullato con archivio intatto, e la copia
parziale regolare viene rimossa dopo la registrazione dell'esito. Un elemento
inatteso nel percorso della copia parziale resta per l'ispezione senza impedire
la registrazione del rifiuto. Un giornale illeggibile resta per l'ispezione e non
blocca l'archivio, già coerente. La copia `previous.db` non viene mai rimossa
in automatico: solo una conferma dell'amministratore, che ne verifica
l'impronta e registra `discarded.json`.

Le prove in `lib/security/account-reset-journal.test.ts` uccidono con SIGKILL
un processo reale su SQLite sintetico in cinque punti (dopo l'intento, dopo la
copia, dentro la transazione, dopo il commit, dopo la ricevuta) e riaprono con
`openDbServer` in un nuovo processo. Non provati: perdita di alimentazione,
Windows e Linux, dischi pieni durante la copia. Su Windows il percorso non
rinomina l'archivio aperto: rinomina solo la copia chiusa; resta da provare
sul campo. Il recupero completo dal file `.mediflow-recovery` resta la CLI
offline descritta sopra.

## Prove HTTP e recupero offline del 4 novembre 2026

`lib/security/account-reset-http.test.ts` esercita le route Next con login HTTP
reale, su archivio sintetico. Una copia isolata dei sorgenti collega il callback
di fase già esistente a una barriera: il processo che serve la richiesta viene
ucciso con SIGKILL dopo intento, copia, mutazione non commessa, commit e ricevuta.
Il riavvio verifica riconciliazione, login, generazione, righe cliniche e integrità
della copia conservata. Prima del commit gli account restano quelli originali;
dopo il commit gli account sono assenti e occorre una nuova configurazione.
All'intento la copia non è ancora stata creata.

Il caso negativo occupa con una directory il percorso della copia parziale:
l'apertura esclusiva fallisce realmente, il reset risponde con errore e ricevuta
`aborted`, le credenziali restano valide anche dopo il riavvio. Questo prova una
copia fallita, non l'esaurimento fisico dello spazio o una quota del filesystem.

`lib/recovery-backup.test.ts` invoca anche la CLI in uno pseudoterminale POSIX,
con kit e chiave sintetici, verificando decifratura, involucri, ricevute, tabelle
e storico. I blocchi e le finestre di conservazione tornano allo stato del
backup; i blocchi recuperati impediscono la cancellazione. I moduli territoriali
restano quelli dell'host di destinazione, come per gli altri scambi SQLite:
un backup con Lombardia non abilita Lombardia su un host Core. Il log CLI
dichiara queste due politiche. La ricevuta di reset in `settings` è parte del
backup; i file esterni di `medical.db.reset-journal` non lo sono.

Queste prove HTTP usano Next in sviluppo su Mac. Non qualificano il reset GPUI,
una build standalone di produzione, altri sistemi o hardware, né la perdita di
alimentazione. Il restore completo resta esclusivamente offline.

## Emendamento WUL-975: recupero completo a blocchi

Il formato `MDFREC02` usa la stessa master key residente nel browser e una
chiave AES-256 casuale per ogni backup. Il kit e la chiave cartacea conservano
il formato e il ruolo attuali. Il lettore continua ad aprire `MDFREC01`.

L'intestazione è lunga 76 byte. Al prefisso di 8 byte seguono un nonce casuale
di 12 byte, la chiave del file avvolta in 48 byte e la misura dello snapshot
SQLite in un intero senza segno a 64 bit big-endian. Il wrapping AES-GCM usa
il dominio `mediflow.recovery-backup.key.v2` come AAD. I dati seguono in
blocchi da 1 MiB, con l'ultimo eventualmente più corto. Per ogni blocco il
nonce di 96 bit codifica l'indice big-endian a partire da zero. L'AAD concatena
l'intestazione, il tag precedente (16 zeri al primo blocco) e un byte di tipo
(0 per i dati). Un record finale vuoto usa il nonce successivo e tipo 1.
Tutti i tag sono di 128 bit. La misura dichiarata, l'esatta fine del file e
il tag finale sono obbligatori. La catena lega il tag finale alla sequenza
completa dei blocchi. Il tetto di 32 GiB limita l'uso della singola chiave a
32.769 invocazioni. [NIST SP 800-38D](https://csrc.nist.gov/pubs/sp/800/38/d/final)

Il server invia lo snapshot sotto la stessa autorità, a blocchi e con
contropressione. L’intestazione HTTP `x-mediflow-snapshot-bytes` indica la
misura dello snapshot, indipendentemente dal framing HTTP. La copia temporanea è privata e viene rimossa alla chiusura
del flusso o all'annullamento. Nel browser il selettore di salvataggio apre
una scrittura su disco che si conclude solo dopo l'ultimo tag. Il browser
deve supportare il salvataggio a flusso. La verifica usa il file scelto
dall'utente e la chiave sbloccata.

La CLI decifra per blocchi in una destinazione di lavoro privata. Soltanto
dopo l'autenticazione del file completo esamina lo snapshot, verifica
l'account e accede al protocollo di sostituzione già previsto da questo ADR.


## Verifica della leggibilità prima dello scarto

Dopo un reset completato l’archivio può contenere dati della vecchia chiave anche se sono entrati dopo il reset. Il confronto con la copia precedente non identifica questi dati. Lo scarto richiede che tutti i campi cifrati attuali si possano aprire con la credenziale corrente dell’amministratore. Con un archivio privo di buste cifrate basta la conferma ordinaria. La stessa regola vale per la copia conservata da un reset annullato.

Il verificatore è un comando della distribuzione locale, eseguito dall’operatore sul computer dell’archivio. Apre in sola lettura un’istantanea SQLite, riceve la credenziale dal terminale e prova l’apertura delle buste nello stesso processo. La credenziale, le chiavi e i contenuti restano in quel processo. L’operazione Web conserva la propria autenticazione indipendente. La fiducia nel verificatore si basa sul software installato e sui permessi del giornale locale privato, lo stesso confine che protegge già la copia da eliminare. Chi controlla quel sistema operativo può già accedere direttamente ai file.

Solo a verifica completa il comando pubblica nel giornale una ricevuta con una durata di dieci minuti, legata a operazione, copia, generazione, account, involucro della chiave e impronta dei campi controllati. Il comando firma la ricevuta con la propria identità Ed25519, registrata dal terminale in una cartella privata accanto al database. Il server legge la chiave pubblica da quella registrazione e accetta la ricevuta solo dal giornale. Ricalcola l’impronta mentre detiene la transazione SQLite IMMEDIATE che protegge lo scarto. Un campo aggiunto, sostituito o reintrodotto nel frattempo richiede una nuova verifica. Il rifiuto lascia intatti sia l’archivio sia la copia. Una busta danneggiata o appartenente a un’altra chiave richiede di recuperare i dati prima dello scarto.
