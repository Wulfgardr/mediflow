# ADR 0142: ammissione delle connessioni SQLite durante la manutenzione

Date: 2026-10-08

Status: Accepted — admission/scheduler; lifecycle Web gestito nell’ADR 0144

## Problema e confine

Lo swap con journal conserva snapshot autonome e distingue il commit dalla
pulizia, ma richiede che altri writer non operino sull'archivio durante la
sostituzione. Lo scheduler apre direttamente SQLite fuori dal processo Web,
attende la serializzazione del backup e scrive lo stato in `settings`. Il suo
precedente ramo d'errore apriva una seconda connessione senza chiudere la prima.
Un lock sulla directory dei backup e un guard in memoria dello swap non
coordinano queste connessioni.

Questa tranche fornisce il protocollo di ammissione condiviso e collega lo
scheduler. Il collegamento Web è definito nell’[ADR 0144](0144-archive-generation.md):
assenza di connessioni registrate non prova assenza di operazioni Web asincrone
né di processi che non partecipano al protocollo. Il repair senza lifecycle proprietario resta indisponibile.

## Decisione

`lib/sqlite-maintenance-admission.mjs`, importabile sia da TypeScript sia dal
runner Node, associa al target canonico la directory
`medical.db.maintenance-admission`. `protocol.json` contiene versione e target;
`leases/<uuid>.json` contiene le registrazioni; `intent.json` rappresenta una
richiesta di manutenzione. La directory `gate` serializza le modifiche brevi.
I processi che partecipano condividono il filesystem locale e lo stesso spazio dei PID.

`openAdmittedSqlite` registra e sincronizza un lease prima del costruttore nativo.
Un intent presente o residui dello swap impediscono l'apertura. Il lease dura
fino alla chiusura verificata della connessione: `close()` chiude prima SQLite,
poi rimuove esclusivamente il proprio record sotto il gate. Una chiusura
fallita o un'apertura nativa incerta mantengono il lease finché il processo
può ancora detenere la connessione. Un record di identità incerta blocca la manutenzione.

`runWithSqliteMaintenance` pubblica un intent sotto lo stesso gate usato dalle
ammissioni. Da quel punto nessuna nuova connessione partecipante può aprirsi;
quelle già registrate possono completare e chiudersi. La callback viene
raggiunta soltanto dopo il drain di tutti i lease registrati entro una deadline
monotona. La deadline limita l'attesa dei lease: zero lease osservati sotto
gate dopo la pubblicazione dell'intent costituiscono un drain riuscito anche
oltre la deadline. Un `preflight` facoltativo gira sotto esclusione prima che l'operazione
sia considerata iniziata: se rifiuta, l'intent verificato si rimuove e i dati dell'archivio restano intatti
(il ripristino dal backup di recupero ci ricontrolla la destinazione, ARCH-05).
Timeout prima della callback non tocca il database e consente di
annullare soltanto l'intent verificato di quella stessa invocazione.
Mentre attende le chiusure, il proprietario conta i file senza prendere il gate.
Quando la directory appare vuota o scade il tempo, riprende il gate e verifica
l'intent e tutti i lease prima di entrare in manutenzione.

Ammissione sincrona, chiusura asincrona e manutenzione usano lo stesso budget
predefinito di 5 secondi. Un timeout esplicito resta vincolante; la scadenza
non elimina lease o gate e non sostituisce la verifica sotto gate.

L'intent resta per tutta la callback. Un errore o crash dopo il suo ingresso
conserva l'intent, perché il modulo non conosce gli effetti del lavoro di
manutenzione. Il completamento riuscito consente la rimozione verificata e
sincronizzata dell'intent. La callback è destinata al proprietario del lifecycle
già drenato: non è una nuova autorità HTTP e non costituisce una prova del drain
Web. Il proprietario è responsabile della chiusura degli handle che apre durante
la callback prima di dichiararla completata.

Il runner dei backup usa un solo handle ammesso in `try/catch/finally`. Se il
lavoro fallisce dopo l'ammissione, registra l'errore sullo stesso handle e poi
chiude. Se l'ammissione viene negata, non apre una seconda connessione per
scrivere l'errore; restituisce il fallimento operativo fuori dal database.
Un errore di chiusura impedisce di riportare un completamento riuscito.
Registrazione OS, abilitazione dello scheduler, formato del backup, audit e
guard dei comandi review restano invariati.

## HOLD e recupero

Versione o target discordi, file inattesi, record malformati, link, identità
perduta, gate interrotto e sincronizzazione non verificata producono
`SQLITE_MAINTENANCE_HOLD`. L'età del record, un segnale inviato e la chiusura
del canale IPC non provano che il processo sia terminato. Ogni ritiro segue
le condizioni specifiche per gate, lease o intent descritte qui sotto.
Un'installazione aggiornata deve prima fermare i vecchi processi non partecipanti:
assenza di lease non dimostra che un vecchio runner non stia operando.

### Recupero del solo gate dopo un processo terminato (WUL-795)

Un arresto può interrompere la chiusura dopo la pubblicazione di `gate/owner.json`
e prima del `finally` che rimuove il gate. Lo standalone di produzione resta
allora senza accesso all'archivio, anche se SQLite è integro. Per questo
mutex breve si ammette il recupero quando il record è completo, ha versione,
UUID e target canonici e `process.kill(pid, 0)` restituisce esattamente `ESRCH`.
Un processo vivo, un errore di permesso, un PID riusato o un record ambiguo
mantengono HOLD; l'età del marker non viene usata.

Il recupero rinomina atomicamente la directory non vuota in
`medical.db.maintenance-retired/gate-<uuid-del-record>` e la conserva. Due
osservatori dello stesso record usano la stessa destinazione: il secondo non
può sovrascriverla con un gate nuovo appartenente a un processo vivo. La
destinazione sta fuori dalla directory di ammissione perché la 0.9.0 rifiuta
ogni nome che non conosce: dopo un gate ritirato il ritorno alla 0.9.0 deve
ancora aprire l'archivio (WUL-1021). Le directory `gate-retired-<uuid>` già
create dentro la directory di ammissione da build precedenti restano ammesse
solo con il record originale integro e corrispondente al nome. Chi prende il
gate le sposta in `medical.db.maintenance-retired/gate-<uuid>` con lo stesso
contenuto. Se il nome di destinazione esiste già, se il PID del record
risponde o se il filesystem rifiuta lo spostamento, la directory resta dov'è
e l'operazione prosegue. Un record illeggibile o discorde dal nome ferma
invece l'apertura in `layout()`, prima di prendere il gate, con lo stesso
codice della versione precedente: nulla viene spostato né cancellato.

Il ripristino dal backup di recupero in una cartella senza archivio accetta
`medical.db.maintenance-retired` solo se contiene esclusivamente gate e
intent ritirati con record validi (`hasOnlyRetiredMaintenanceEvidence`):
sono evidenza del protocollo, non di dati clinici. Qualunque altra voce
continua a rifiutare il ripristino.
Il ripristino della 0.9.0 esenta solo `.maintenance-admission` e quindi
rifiuta con `medical.db.maintenance-retired` accanto a un archivio assente:
è dedotto dal codice identico al tag, non eseguito. Lo stesso controllo,
nella candidata come nella 0.9.0, rifiuta anche `medical.db.reset-journal`
lasciata da un reset dell'account; non riguarda questa decisione.

Una directory `gate` senza `owner.json` completo nasce sia da un rilascio
interrotto fra la rimozione del record e quella della directory, sia da
un'acquisizione interrotta prima del record durevole; sul disco i due stati
sono identici e il secondo è anche quello di un acquirente vivo. Non si
ritira: l'apertura resta ferma e il medico legge che una manutenzione non è
conclusa. Un tecnico la rimuove a MediFlow chiuso.

Il ritiro del gate permette a un nuovo processo di aprire l'archivio. I lease
e l'intent restano al loro posto. Le directory ritirate conservano soltanto
evidenze del protocollo sul filesystem locale.

### Lease di un processo terminato durante l’uso dell’archivio (WUL-1042)

Dopo un arresto forzato può restare il lease di una connessione Web. Il
ripristino da backup di recupero e la sostituzione tramite repair chiedono
l'esclusiva all'archivio. Quando pubblica il proprio intent,
`runWithSqliteMaintenance` controlla sotto il gate tutti i record. Per
ritirare un lease devono coincidere versione, target canonico e UUID del nome
del file. Il record deve avere i campi previsti, un ruolo valido e un PID
intero tra 1 e 2147483647.

Se `process.kill(pid, 0)` restituisce `ESRCH`, il kernel ha già rilasciato
gli handle di quel processo. Il proprietario della manutenzione elimina il
lease e sincronizza la directory `leases`. Se un processo termina durante
l'attesa, il controllo finale alla scadenza può ritirarne il lease nello
stesso tentativo. La callback parte solo dopo la verifica sotto il gate di
ogni registrazione. Il ritiro conserva il formato della 0.9.0 e non crea file.

Un PID ancora presente, anche se riutilizzato da un altro processo, mantiene
la registrazione. Alla scadenza il comando di recupero segnala che il
PID registrato risulta ancora attivo. Un errore di permesso o un record
incompleto mantiene il blocco e il comando segnala che il processo non è
verificabile. Il recupero sincrono di uno swap all'avvio continua a richiedere
che la directory dei lease sia già vuota.

### Intent di uno swap interrotto da un processo terminato (WUL-1021)

Lo swap di produzione gira dentro `runWithSqliteMaintenance`. Un arresto del
processo dopo il journal dello swap lascia quindi sia `intent.json` sia
`medical.db.swap-recovery`. Con la sola regola precedente l'avvio si fermava
con `startup_not_drained`, anche quando il journal permetteva di dimostrare
quale archivio riaprire: il recupero dello swap non veniva mai raggiunto.

All'avvio, e solo dentro `runWithSqliteMaintenanceSync`, l'intent si ritira
quando valgono insieme queste condizioni, verificate sotto il gate:

- il recupero dello swap è già dimostrabile in sola lettura
  (`terminatedSqliteSwapOwner`): journal integro, proprietario del journal
  terminato, originale verificato prima del commit oppure commit valido e
  archivio corrente integro dopo;
- l'intent è un record completo e, se è della manutenzione che sostituiva
  (`role: maintenance`), il suo PID coincide con quello del journal, la cui
  terminazione è già verificata al punto precedente; se è di un recupero
  all'avvio precedente (`role: swap-recovery`), il suo processo non risponde
  oppure il suo PID è quello del processo che si avvia;
- non resta alcun lease.

Il recupero all'avvio pubblica il proprio intent con `role: swap-recovery`.
Così un arresto durante la verifica dell'originale, che su un archivio grande
dura secondi, non lascia un intent che il journal non spiega: l'avvio
seguente lo ritira e riprende (WUL-824, ARCH-08). Se il recupero precedente
è ancora in esecuzione, il suo intent resta e l'avvio si ferma. Se aveva già
toccato i file (`restore.db`, `failed.db`), il journal non è più dimostrabile
e l'avvio resta fermo come prima. Le versioni precedenti leggono quel ruolo
come una manutenzione in corso.

Dentro il taglio di avvio il recupero rende durevole la decisione
(`committed.json`). Il gate finale del taglio, atteso con lo stesso budget
dell'ammissione, rimuove l'intent in modo durevole e solo dopo, sotto lo
stesso gate, pulisce il journal: un arresto fra i due passi lascia il journal
senza intent e l'avvio seguente completa il recupero, mentre un secondo
avvio non può pubblicare il proprio intent finché la pulizia non è finita. Se resta occupato oltre il budget, l'intent rimane ma il
journal anche, e l'avvio seguente completa il recupero (ARCH-07).

Il ritiro sposta l'intent in `medical.db.maintenance-retired/intent-<id>.json`,
accanto all'archivio e fuori dalla directory di ammissione. Lì resta come
evidenza senza aggiungere nomi che la 0.9.0 e le versioni precedenti a questa
regola non conoscono: tornare a una di queste versioni dopo un recupero apre
l'archivio invece di fermarsi su `unknown_artifact`. Nello stesso passaggio
sotto gate si pubblica l'intent del processo
che recupera; un secondo avvio concorrente trova quindi un intent vivo e resta
fermo. Proprietario vivo, PID riusato da un altro processo vivo, errore di
permesso, journal assente o discorde, intent di un altro proprietario, lease
residuo o nome di ritiro già occupato mantengono HOLD senza modificare file.
Per questo `openDbServer()` e il launcher Web verificano la prova dello swap
prima di entrare nella manutenzione di avvio: se manca, si fermano senza
pubblicare un proprio intent, che altrimenti resterebbe dopo l'errore e
bloccherebbe l'archivio anche quando il proprietario vivo ha finito.
Un intent senza journal di swap, per esempio dopo uno swap completato o dopo
un'altra manutenzione, resta HOLD: il modulo non conosce gli effetti di quel
lavoro.

Il controllo Web dell'archivio tratta il journal di swap come archivio
presente, così anche l'arresto nella fase in cui `medical.db` è stato ritirato
passa dal recupero invece di essere mostrato come archivio mancante.

## Integrazione operativa Web

Il lifecycle Web deve impedire nuovo lavoro, attendere le operazioni già
avviate, chiudere gli handle e fornire una ricevuta terminale del processo
posseduto prima dello snapshot. Un'operazione che ha letto il database A non
deve riprendere e scrivere nel database B. Il solo proxy di SQLite o una flag
nel route non garantisce questo confine.

Il collegamento di `db-server`, recovery all’avvio, owner del processo Web e
route repair è implementato nell’[ADR 0144](0144-archive-generation.md). Anche gli altri tool
diretti che possono operare sul target gestito devono partecipare o avere un
confine offline/sintetico verificato. Il modulo non autorizza uno swap sulla
base di un censimento incompleto. Non si presume approvata una nuova API,
capability di autenticazione o rappresentazione delle credenziali.

La distribuzione include esplicitamente la chiusura degli import del runner:
nove sorgenti e diciotto file JavaScript/JSON delle dipendenze con SHA-256
fissati nel contratto `scripts/scheduled-backup-runtime-contract.mjs`, più il
binario nativo SQLite. Le dipendenze sono `better-sqlite3`, `bindings` e
`file-uri-to-path`. I 28 include letterali di Next sono confrontati nei test
con il roster canonico, senza aggiungere import alla superficie resolver
protetta. Il contratto verifica il payload standalone e la copia `WebRuntime` del
builder Mac, prima della rilocazione nativa. I nove sorgenti hanno regole
Git `eol=lf` esplicite, così la conversione CRLF del checkout non ne altera
l'identità. Ogni modifica ai sorgenti fissati
richiede un aggiornamento deliberato e revisionato dei relativi hash.

La verifica importa il runner e le dipendenze ESM/CJS dal solo payload fisico
in un processo Node 24 separato, senza avviare il job, senza permesso di
scrittura o caricamento di addon nativi. Prima di eseguire il codice, il
processo proprietario verifica tutti gli hash fissati, indipendenti dai
manifest e dall'output del payload. Nome/versione e una ricevuta stampata dal
processo figlio non sostituiscono questa verifica. File mancanti, hash discordi,
link e risoluzione esterna impediscono il proseguimento del packaging. La presenza
del binario SQLite non ne dimostra l'ABI; i controlli nativi restano separati.
Questa verifica non è una SBOM né una qualifica della firma o del funzionamento
di un artefatto distribuito. La sua ricevuta vale per il payload effettivamente
fornito al controllo; fixture e import locali non qualificano altre build.

Il successo del drain dello
scheduler non chiude da solo il requisito del repair esposto. L'accettazione
operativa richiede un repair autorizzato completo, riavvio riuscito, verifica
del nuovo archivio e successivo backup programmato riuscito.

## Flush Windows su NTFS locale

Su Windows Node 24 usa `FlushFileBuffers`, che richiede un handle con accesso
in scrittura. I flush espliciti di file esistenti e directory usano quindi
`r+`; POSIX conserva `r`. Non cambiano ordine delle scritture, journal, commit,
rollback o propagazione degli errori di sincronizzazione.

La garanzia della struttura di directory descritta da
[MS-FSA 2.1.5.7](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-fsa/0de7dc40-9627-437e-a4df-c4696cdc3d02)
è limitata a NTFS dalla [nota 80](https://learn.microsoft.com/en-us/openspecs/windows_protocols/ms-fsa/4e3695bd-7574-4f24-a223-b4679c065b63).
Un risultato positivo su altri filesystem non basta. Prima degli effetti,
un controllo PowerShell fisso e di sola lettura ammette soltanto directory
esistenti su un volume locale fisso NTFS, senza reparse point negli antenati.
Il percorso è passato come dato, mai interpolato nel comando. UNC, device,
filesystem ignoto, timeout o controllo non disponibile mantengono HOLD.
Non si cambiano ACL, policy o configurazione del sistema.
Dopo la validazione del normale percorso locale, il checker costruisce
internamente il prefisso Windows esteso per non rimuovere spazi finali dai
componenti: esistenza e attributi di ogni antenato devono riferirsi alla stessa
directory vista da Node. Namespace forniti dal chiamante restano rifiutati.

Il controllo precede la canonicalizzazione dell'ammissione e dello swap;
include il parent del backup opzionale prima dello scambio. Si ripete alla
chiusura del lease e al completamento del recupero, senza cache di processo.
Non viene ripetuto a ogni polling del gate. Le directory private del protocollo
restano soggette ai controlli di identità e link esistenti. Come le altre
operazioni del protocollo, il controllo presuppone un sistema operativo fidato:
non protegge da un amministratore che sostituisce volumi durante un'operazione.

Fonti della mappatura: [libuv di Node 24.21](https://github.com/nodejs/node/blob/v24.21.0/deps/uv/src/win/fs.c)
e [FlushFileBuffers](https://learn.microsoft.com/en-us/windows/win32/api/fileapi/nf-fileapi-flushfilebuffers).
La qualifica riguarda questi percorsi sul filesystem dichiarato; non aggiunge
supporto a storage remoto né una promessa di RPO zero o perdita di alimentazione.

## Verifica

Fixture interamente sintetiche con SQLite reale e barriere tra processi:
ammissione prima dell'intent, intent prima dell'apertura, pagine WAL, chiusura
fallita, crash di partecipante/owner, deadline senza snapshot, record ambigui e
sincronizzazione fallita. Le prove del runner verificano successo ed errore
prima dello snapshot, assenza del secondo writer, chiusura in `finally` e
rifiuto senza modificare lo stato dello scheduler.

Le ricevute di esecuzione appartengono al pin candidato. Le prove locali macOS
non qualificano filesystem Windows/Linux, locked-file semantics, directory
fsync, scheduler installato, power loss o parità del runtime distribuito.
Sincronizzazioni non supportate falliscono; non esiste un fallback che le
trasformi in successo. Nessun RPO zero o recupero completo di dati/chiavi viene
affermato. La custodia dell'envelope C06/C07 resta un contratto separato.
