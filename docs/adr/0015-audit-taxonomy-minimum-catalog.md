# ADR 0015: Taxonomy audit minima e logging PHI-safe

Date: 2026-03-17  
Status: Accepted

---

## Problema

MediFlow non ha ancora una taxonomy audit canonica e versionata. Senza una
lingua comune, i log rischiano di diventare ad hoc, incoerenti tra web e native
e, soprattutto, troppo ricchi di dettagli clinici.

Serve una base minima per tracciare chi ha fatto cosa, quando, da quale
superficie e con quale esito, senza trasformare il logging applicativo in un
contenitore di PHI.

## Contesto

- `ARCHITECTURE.md` e `SECURITY.md` impongono local-first, nessun egress cloud
  di default e logging PHI-safe.
  taxonomy e i confini, non il writer append-only completo.
- Non vogliamo toccare backup, parity native o UI per introdurre questa base.

## Opzioni

1. Continuare con log testuali liberi e convenzioni locali per ciascun modulo.
2. Definire un envelope audit generico ma senza catalogo versionato.
3. Introdurre un catalogo audit versionato con schema minimo e confini PHI-safe
   espliciti.

## Trade-off

- Opzione 1:
  - Pro: nessun lavoro iniziale.
  - Contro: drift, scarsa auditabilita e alto rischio di leak.
- Opzione 2:
  - Pro: un po' piu ordinata dei log liberi.
  - Contro: manca una fonte di verita stabile e valida per i client.
- Opzione 3:
  - Pro: contratto chiaro, auditability migliore, difesa migliore contro
    logging eccessivo.
  - Contro: richiede disciplina e un follow-up per il writer append-only.

## Decisione

Adottiamo l'opzione 3.

La taxonomy canonica e `audit.v1`.

### Event catalogo minimo

Eventi core:

- `auth.login.succeeded`
- `auth.login.failed`
- `auth.logout`
- `patient.created`
- `patient.updated`
- `patient.deleted`
- `patient.restored`
- `entry.created`
- `entry.updated`
- `entry.deleted`
- `therapy.created`
- `therapy.updated`
- `therapy.deleted`
- `observation.created`
- `observation.updated`
- `observation.deleted`
- `settings.updated`

Regole:

- ogni evento deve essere classificato con un `eventType` stabile e non libero
- l'esito deve essere esplicito (`success`, `failure`, `denied`)
- il catalogo non deve includere testo narrativo o motivazioni cliniche libere

### Schema evento v1

Ogni record audit deve seguire questo shape logico:

```ts
type AuditEventV1 = {
  schemaVersion: 1;
  eventId: string;
  eventType: string;
  occurredAt: string;
  outcome: 'success' | 'failure' | 'denied';
  actorType: 'user' | 'system';
  actorRef: string;
  subjectType: 'session' | 'patient' | 'entry' | 'therapy' | 'observation' | 'settings';
  subjectRef?: string;
  sourceSurface: 'web' | 'native' | 'api' | 'job';
  requestId?: string;
  redactedMetadata?: {
    changedFields?: string[];
    resourceVersion?: number;
    counts?: number;
    flags?: string[];
    reasonCode?: string;
  };
};
```

Regole di schema:

- `actorRef` e `subjectRef` devono essere riferimenti interni o redatti, mai
  nomi, codici fiscali o testo libero
- `redactedMetadata` puo contenere solo valori strutturati e non narrativi
- `subjectRef` puo essere omesso per gli eventi auth che non hanno un soggetto
  stabile da esporre

### Boundaries PHI-safe

Consentito nel catalogo audit:

- timestamp, outcome e tipo evento
- riferimenti interni o redatti
- numeri di versione, conteggi, flag e codici di stato
- nomi di superfici tecniche (`web`, `native`, `api`, `job`)

Vietato nel catalogo audit e nei log applicativi:

- testo OCR grezzo
- note paziente, diario o prompt AI in chiaro
- allegati o base64
- PIN, token, chiavi o salt
- descrizioni cliniche libere o motivazioni narrative non redatte

## Conseguenze

- Positivo: i lavori futuri su audit trail, actor attribution e viewer possono
  condividere un contratto stabile.
- Positivo: la policy di logging diventa verificabile e allineata tra web e
  native.
- Negativo: i futuri writer dovranno rispettare uno schema piu rigido.
- Vincolo: questa ADR non implementa ancora il writer append-only o l'export.

## First Thin Slice

1. Usare `audit.v1` come fonte canonica per i futuri writer.
2. Tenere i log applicativi fuori dal contenuto clinico.
3. Implementare il writer append-only e la UI/estrazione audit in una issue
   successiva.

## Estensione del 26 settembre 2026 — pilota C04 (candidato locale)

Il catalogo `audit.v1` e lo schema append-only restano invariati. Il pilota
WUL-719 riguarda soltanto l'aggiornamento del profilo paziente attraverso le
tre superfici esistenti Web, API-v1 locale e rete associata, dopo la
convergenza sull'operazione unica di WUL-718. Non attesta la migrazione degli
altri writer, assegnata a C05, ne il rilascio o l'ammissione clinica.

### Evidenza obbligatoria e confine di commit

L'aggiornamento paziente, la relativa associazione ambulatoriale e il suo
evento di audit obbligatorio devono appartenere alla stessa transazione
sincrona del database autorevole. Il writer richiesto riceve la transazione
gia aperta: non risolve una seconda connessione, non effettua chiamate esterne
e non intercetta il fallimento per proseguire con successo. Se l'inserimento
dell'evento fallisce, anche modifica, associazione e incremento della versione
sono annullati. La risposta di successo viene prodotta solo dopo il commit.

Gli adapter mantengono autenticazione, autorizzazione, scope e normalizzazione
esistenti. Forniscono solo il contesto attore ricavato dall'host, la superficie
e il riferimento di richiesta. Il core deriva soggetto, azione, esito positivo
e versione dallo stato e dai valori normalizzati che sta salvando. I metadati
contengono nomi dei campi applicati, versione e flag strutturati: mai valori
clinici, testo libero o chiavi sconosciute fornite nel corpo della richiesta.
Il riferimento di richiesta resta correlazione, non prova di identita.

Il contratto di replay resta il controllo della versione: una seconda richiesta
con la versione precedente restituisce conflitto, senza una seconda modifica
ne un secondo evento di successo. Dopo una risposta persa il client rilegge
lo stato corrente; non si introduce una promessa di replay della risposta.

### Confini preservati e prove

- Nessun secondo ledger, outbox o migrazione dello schema. Eventi storici
  leggibili e trigger append-only invariati; rollback del codice senza
  cancellare la storia.
- Il pilota non sostituisce le Clinical Commit Receipts headless, che hanno
  garanzie proprie piu forti.
- Telemetria operativa e tentativi negati possono mantenere i loro contratti
  distinti. Una modifica clinica non diventa telemetria per evitare l'audit
  obbligatorio; i writer non migrati restano un debito esplicito C05.
- Le prove richieste usano SQLite reale temporaneo: errore del sink audit,
  vincolo, limite di pagine del database, interruzione prima del commit,
  risposta persa dopo il commit, concorrenza/replay, riapertura, append-only e
  minimizzazione. Il limite di pagine simula `SQLITE_FULL`, non l'esaurimento
  del disco fisico del computer.

L'accettazione del candidato richiede una review indipendente con contesto
fresco. Il completamento del pilota non equivale al completamento di C04:
la classificazione di tutti i sink e chiamanti e la lista di migrazione C05
devono restare esplicite, con gli elementi non risolti ancora aperti.

La [classificazione corrente dei writer](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/audit-writers.md) elenca i punti
di scrittura, il motivo dell’obbligo e i residui da migrare in C05. Sostituisce
i conteggi iniziali come riferimento operativo, senza modificare i contratti
di sicurezza e delle ricevute headless.

## Estensione C05 del 26 settembre 2026 — DELETE paziente Web e API-v1

Candidato locale da verificare, scritto prima dell'implementazione. Questa
coorte applica il writer obbligatorio ai soli `DELETE /api/patients/{id}` e
`DELETE /api/v1/patients/{id}`. La cancellazione logica resta quella di
[ADR 0066](./0066-patient-soft-delete-lifecycle.md): non elimina la riga, i
figli clinici o le associazioni ambulatoriali. Rete, ripristino amministrativo,
purge, creazione e operazioni multiple restano fuori da questa coorte.

Un'operazione specifica condivisa rilegge il paziente non eliminato, verifica
la versione e salva tombstone, incremento di versione e `patient.deleted`
nella medesima transazione sincrona immediata. Anche un inserimento audit
ignorato senza errore deve impedire il commit. Attore e superficie provengono
dall'host; soggetto, esito e versione sono derivati dall'operazione, mai dal
corpo come autorita di audit. La motivazione non entra nei metadati audit.

`resourceVersion` indica la versione **committata**, come nel pilota PUT:
`expectedVersion + 1`. Si corregge cosi il precedente metadato Web/v1 che
indicava la versione richiesta, senza riscrivere gli eventi storici.
Il conflitto su un paziente ancora attivo resta 409; un paziente gia eliminato
resta 404, anche dopo risposta persa. Non si introduce un replay idempotente
della risposta. Stato e figli vengono riletti per verificare l'esito.

Gli adapter conservano i permessi e la normalizzazione della motivazione.
Usano il controllo dell'oggetto JSON gia introdotto da C05: richieste non
valide sono respinte prima delle scritture. **No contract impact** sulla
superficie v1: nessun nuovo endpoint, campo, permesso o formato di risposta;
400 e 500 mantengono il loro significato documentato.

L'accettazione richiede baseline/candidato SQLite reali, guasti audit inclusi
inserimenti ignorati, successo con un solo evento, assenza di effetti per
dinieghi/conflitti, conservazione dei figli e associazioni, concorrenza e
rilettura dopo riapertura, oltre alla review indipendente del coordinatore.


## Estensione C05 del 26 settembre 2026 — ciclo di vita paziente in rete

Contratto della prossima coorte, scritto prima del suo runtime. Le tre
operazioni gia esistenti di creazione, cancellazione logica e ripristino del
paziente nella rete associata sono una sola famiglia. Non si aggiungono
endpoint, campi, permessi, capability o formati di risposta. Restano distinti
il ripristino dal cestino e la riattivazione di un paziente archiviato.

Ogni operazione usa la stessa transazione sincrona immediata per stato
paziente, eventuale associazione ambulatoriale, incremento di versione ed
evento obbligatorio (`patient.created`, `patient.deleted`, `patient.restored`).
Il writer transazionale gia adottato dal pilota deve confermare esattamente
un inserimento; errore o inserimento ignorato annullano tutti gli effetti.
La risposta di successo puo uscire soltanto dopo il commit. Il precedente
writer best-effort non e un fallback per queste tre operazioni.

Autenticazione, sessione associata, capability, ambulatorio autorizzato,
limite del corpo e controllo dei campi cifrati restano quelli esistenti.
Il servizio non decifra i campi ne modifica i valori cifrati conservati.
Attore utente, identificativo client e riferimento di richiesta derivano
dal contesto host; soggetto ed evento derivano dall'operazione e versione
dallo stato committato (1 per creazione, versione attesa + 1 per le altre).
Metadati limitati a versione e flag strutturati di autenticazione, client e
scope; nessuna motivazione o valore clinico, nessuna autorita dal body.

Cancellazione e ripristino conservano figli, associazioni e stato di
archiviazione secondo ADR 0066. Conflitto su stato disponibile resta 409;
stato non disponibile o fuori scope resta 404. La creazione con ID gia
presente conserva il comportamento esistente del vincolo, senza upsert.
Una risposta persa non autorizza replay del successo: il client rilegge.
Nessuna migrazione schema, outbox, secondo ledger o riscrittura degli eventi.

L'accettazione richiede prove SQLite reali con riapertura: per ciascuna
operazione errore e inserimento audit ignorato devono lasciare lo stato
identico a prima; successo deve produrre un solo evento con versione e
attore corretti. Verificare anche dinieghi, scope, conflitto, duplicati,
conservazione di figli/associazioni/cifrati/archiviazione e assenza di
seconda scrittura dopo risposta persa. La prova HTTP esistente della
famiglia rete deve restare valida, con pairing, sessione e capability reali
sintetici, oltre ai controlli del repository e alla review indipendente.
Questo risultato non chiude C05 globale ne qualifica i client nativi.


## Estensione C05 del 26 settembre 2026 — creazione paziente locale

Contratto scritto prima del codice della coorte. Sono compresi i tre
percorsi esistenti: POST Web legacy, POST Web `fixed-preview-v1` e POST
API-v1 locale. Tutti devono salvare paziente, eventuale appartenenza
ambulatoriale e un solo `patient.created` nella medesima transazione
sincrona immediata. Il writer obbligatorio deve inserire esattamente un
evento; errore o inserimento ignorato annullano tutti gli effetti. Il
successo e restituito solo dopo il commit. Nessun fallback best-effort.

Il percorso con anteprima conserva il suo contratto piu forte: ambulatorio
fissato nella preview dell'host, generazione/sessione correnti, verifica
preliminare e veto finale dell'owner dopo la callback. Se quel veto arriva
dopo gli INSERT, la transazione deve annullare paziente, appartenenza e
qualsiasi audit gia inserito; nessun successo deve precedere il controllo
finale. Non si sostituisce `createPatientAtPreviewDestination` con CRUD
generico e non si modifica l'owner fisico o il registro dei contesti.

Per legacy e v1 restano i rispettivi criteri di scelta dell'ambulatorio,
permessi, sessioni e token. Identita dell'attore, superficie e flag derivano
dal contesto host, risolto prima della transazione senza attese al suo
interno. Soggetto, `patient.created`, esito e versione iniziale 1 derivano
dall'operazione. I metadati possono contenere solo nomi dei campi normalizzati
e persistiti, versione e flag previsti: non nomi arbitrari o autorita
proposti dal body, valori clinici, ciphertext o nonce dell'anteprima.
Il riferimento di richiesta rimane correlazione, non identita.

Validazione, normalizzazione, dati cifrati, stato di archiviazione ammesso
alla creazione v1 e formato della risposta restano invariati. La creazione
e create-only, non upsert: ID duplicati non sostituiscono dati o generano
un secondo evento. Una risposta persa richiede rilettura e revisione; non
introduce retry automatici ne replay garantito del successo. Nessuna nuova
UI, capability, migrazione, outbox o riscrittura della storia.

L'accettazione richiede baseline prima del runtime e i sei fault audit
FAIL/IGNORE sui tre percorsi con confronto di stato completo da connessione
indipendente. Servono successi con evento unico e attribuzione verificata;
veto fisico dell'owner dopo gli INSERT con rollback anche dell'audit;
precondizioni non valide, scadute o di altra generazione senza effetti;
ID duplicato, concorrenza e retry della stessa richiesta senza duplicazioni.
La prova HTTP dei percorsi ammessi e rifiutati e separata dalle prove con
seam di autenticazione. Si riusano le evidenze UI e dei servizi invariati,
con review del delta e controlli pertinenti, senza chiusura globale C05.


## Estensione C05 del 26 settembre 2026 — ripristino amministrativo paziente

Contratto scritto prima del runtime della coorte, dopo il roster delle
operazioni. Il perimetro e il POST esistente `/api/system/restore-patient`;
il GET amministrativo resta di sola lettura. Entrambi richiedono una
sessione Web admin: un token locale, una sessione nativa o il ruolo medico
non conferiscono questa autorita. Restano separati ripristino di rete,
riattivazione dall'archivio, eliminazione definitiva e recupero da backup.

Il POST continua ad accettare `patientId`, senza introdurre versione
attesa del client, grant, receipt o replay garantito. L'host acquisisce una
transazione SQLite sincrona immediata prima di leggere stato e versione
correnti. Paziente assente resta 404; paziente non cancellato logicamente,
compresa una richiesta ripetuta dopo il successo, resta 409. Il ripristino
cancella soltanto i due campi del tombstone, aggiorna `updatedAt` e incrementa
la versione corrente di uno. Conserva archiviazione, ciphertext, associazioni
ambulatoriali e figli. L'UPDATE verifica ID, versione letta e tombstone;
deve modificare esattamente una riga, altrimenti la transazione fallisce.

Il medesimo commit deve contenere un solo evento `patient.restored`, scritto
con il writer audit transazionale obbligatorio gia adottato. Errore o INSERT
ignorato annullano tutti gli effetti. Solo dopo il commit puo uscire la
risposta esistente `{success:true, patientId, version}`. Le richieste
concorrenti osservano la decisione serializzata dell'host; una seconda
richiesta non restituisce il successo precedente e non genera un altro
evento. La rilettura autorevole dello stato resta necessaria dopo un esito
incerto, senza retry automatici.

Attore, superficie Web e flag di sessione derivano dalla sessione admin
ammessa, non da body, header di superficie o un bearer aggiuntivo. Il
riferimento di richiesta e solo correlazione. Metadati limitati ai due nomi
di campo del tombstone, versione risultante e flag di autenticazione:
nessun motivo di cancellazione, contenuto clinico o valore cifrato.

Il corpo ammesso contiene soltanto `patientId`, stringa non vuota dopo trim.
Il raccordo C05 seguente introduce esplicitamente un massimo di 65.536 byte
per questo POST: 413 per eccesso dichiarato o osservato, 400 per JSON
malformato, null, array, primitivo o proprieta non supportate, prima di
qualunque scrittura. Nessuna nuova semantica di versione del client. Questa
coorte non completa la normalizzazione generale degli input C05.

L'accettazione distingue baseline e candidato: SQLite reale con audit FAIL
ed IGNORE, UPDATE ignorato, confronto completo da connessione riaperta,
conservazione di figli e associazioni, evento unico e attribuzione host.
Servono rifiuti di autenticazione/ruolo senza effetti, JSON non valido,
404/409, contesa e riproposizione dopo successo. Le prove HTTP con cookie
reali sono separate dalle seam dei test di handler; il token solo non deve
autorizzare il ripristino. Si riusano primitive e prove non modificate e si
riesamina il delta indipendentemente, senza dichiarare chiusi C05 o C14.


### Raccordo C05 successivo alla prima consegna amministrativa

La prima consegna ha dimostrato atomicita e attribuzione dell'audit, ma la
review del requisito WUL-720 ha rilevato un residuo: le proprieta estranee
venivano ignorate, compresi `version` ed `expectedVersion`. La precedente
scelta di non introdurre una allowlist non soddisfa il requisito sui campi
non supportati; questo raccordo la sostituisce per il solo POST di ripristino
amministrativo, prima del relativo nuovo delta runtime. Lo snapshot della
prima consegna e le sue prove restano immutati, con accettazione circoscritta
all'atomicita/audit e non a tutto il contratto di input.

Il body ammesso contiene soltanto `patientId`, stringa non vuota dopo trim.
Ogni altra proprieta deve produrre 400 prima di scritture o audit, anche se
porta nomi di attore, superficie o controllo versione. Non si introduce CAS
del client: un campo versione non appartiene a questa operazione e non deve
sembrare accettato. Il successo viene provato con il solo campo ammesso;
header aggiuntivi non autorevoli restano una prova distinta sull'identita
host, non una giustificazione per accettare proprieta estranee nel body.
Autenticazione e ruolo Web admin precedono qualsiasi lettura del corpo.

Il budget del corpo e un requisito distinto dalla forma JSON-object e dalla
allowlist. La ricerca delimitata non ha trovato un massimo gia governato
per questo POST. Il raccordo del 26 settembre, concordato con il Chief of
Staff nel mandato C05, introduce quindi una NUOVA restrizione esplicita:
massimo 65.536 byte (64 KiB) per il solo inviluppo amministrativo di questa
operazione. Non e un limite ereditato da native/network, allegati, AI o Next.
La busta contiene un solo identificativo opaco, non dati clinici o ciphertext.

Dopo autenticazione e ruolo Web admin, leggere il corpo con la primitiva
canonica `readBoundedJsonBody` in modalita `request-json`, usando una costante
locale alla route. Il massimo riguarda sia la dimensione dichiarata sia i
byte effettivi, prima di decodifica/parse: 413 se uno supera il tetto, senza
troncature e senza transazione/audit. Il confine esatto e ammesso quando
forma e campo sono validi; UTF-8 e contato in byte, anche tra chunk.
Restano 400 per errori di lettura/JSON, forma o proprieta non supportate.
Non introdurre nuovi limiti di durata o operazioni simultanee e non
presentare questo vincolo byte come garanzia sul tempo totale di lettura.

Compatibilita: in precedenza identificativi opachi e whitespace non avevano
un massimo documentato per questo ingresso. Inviluppi storicamente ammessi
ma superiori al nuovo tetto ora ricevono 413. Questa e una restrizione
intenzionale del contratto, non l'esito di un censimento dei client reali;
nessun dato clinico reale e stato consultato. I vecchi snapshot conservano
contratto e prove storici, senza riscriverne l'accettazione.

Accettazione del delta: confine esatto e superamento di un byte, UTF-8
multibyte, chunked e Content-Length assente o fuorviante, eccesso dichiarato
rifiutato prima della prima lettura, auth-prima-accesso/lettura, stato SQLite
completo invariato sui rifiuti e HTTP 413 con positivo ammesso. Riutilizzare
suite e semantiche del reader canonico, transazione/audit e altre superfici
immutate; nessun normalizzatore generico o ampliamento ad altri writer.


## Estensione C05 del 26 settembre 2026 — diario clinico ordinario

Roster congelato prima del runtime: POST `/api/entries`, PUT/DELETE
`/api/entries/{id}`, POST `/api/v1/patients/{id}/entries`, PUT/DELETE
`/api/v1/patients/{id}/entries/{entryId}`, POST e PUT dei corrispondenti
percorsi `/api/v1/network/patients/{id}/entries*`. Sono otto mutazioni,
non dieci: i due export di `network-entry-write` sono writer delle due
route rete, non ulteriori operazioni. GET, altre famiglie cliniche e il
writer SOAP headless con grant/receipt piu forti restano fuori da questa
coorte. Non vengono aggiunti DELETE rete, hard delete, nuove capability
headless o autorita di scrittura per agenti.

La baseline reale su SQLite ha riprodotto tutte le sedici combinazioni
operazione/superficie con fault audit FAIL e IGNORE: successo HTTP del
handler e modifica persistita senza evento. Ha inoltre osservato JSON null
o malformato convertiti in 500, proprieta estranee accettate, date booleane
convertite in timestamp e tipo numerico ignorato durante una modifica
altrimenti valida. Queste sono osservazioni precedenti alla correzione,
non accettazione del comportamento. Auth e capability nella baseline sono
seam dichiarati; le prove HTTP restano un passaggio distinto.

### Decisione del confine ordinario

Creazione e aggiornamento del diario convergono su una sola operazione
ordinaria condivisa per ciascuna semantica, non su un framework CRUD.
Gli adapter conservano ammissione Web, token locale e capability/sessione/
scope del paired client. Nella stessa transazione sincrona IMMEDIATE
vengono risolti identita e appartenenza della voce, currentness, scrittura
con esattamente una riga interessata ed evento audit obbligatorio tramite
la primitiva C04. Nessun await o connessione audit distinta nel callback.
Un inserimento audit fallito o ignorato, oppure una scrittura ignorata dopo
il controllo della versione, non produce successo: rollback di tutti gli
effetti. La risposta positiva viene costruita dopo il commit.

Il contesto audit deriva esclusivamente dall'ammissione host. Nelle route
Web un bearer aggiunto alla sessione non cambia l'attore/superficie ammessi;
API locale e rete conservano la propria attribuzione e i flag governati.
Soggetto, tipo evento e resourceVersion derivano dall'operazione e dallo
stato. changedFields deriva solo dai nomi dei valori effettivamente
normalizzati/applicati, mai da chiavi estranee o contenuti clinici.

Le differenze di contratto restano esplicite: Web e API locale non ricevono
le autorizzazioni della rete o viceversa; la rete mantiene i propri vincoli
ENC, i campi AI/document-derived esclusi e i timestamp controllati dall'host.
Metadata, riferimenti allegati e ciphertext restano opachi e conservano la
rappresentazione ammessa. Nessuna decifratura o reinterpretazione clinica.
Gli esiti e i payload 409 di concorrenza restano quelli della voce diario.

Il replay di create con identificativo esplicito e payload esattamente uguale
resta idempotente soltanto in rete, con 200 e nessun secondo evento; payload
diverso e conflitto. Nei create locali l'identificativo gia occupato produce
409 senza effetti invece del precedente 500 di vincolo, senza introdurre
la garanzia idempotente della rete. La ripetizione di una modifica con la
vecchia versione restituisce 409 e non registra un secondo successo.

### Ingressi della stessa famiglia

Un controllo specifico per il diario precede i normalizzatori esistenti,
senza cambiare quelli di terapie, osservazioni o checkup. JSON null, array,
primitivi, malformato, proprieta proprie non ammesse, identificativi espliciti
non stringa/vuoti e valori invalidi producono errori client prima degli
effetti. Identificativi opachi validi non sono trasformati in UUID; un UUID
viene generato soltanto quando l'identificativo di create e omesso.
Le versioni devono essere interi positivi rappresentabili esattamente, con
incremento sicuro. Date numeriche finite gia ammesse restano compatibili;
booleani, oggetti e valori non validi non sono date. In un update, type e
content presenti devono essere stringhe, non ignorati se di tipo diverso.

Compatibilita locale esplicita: i chiamanti Web correnti inviano createdAt e
updatedAt. createdAt viene validato ma l'istante memorizzato resta dell'host;
updatedAt mantiene la normalizzazione storica. Questo adapter puo essere
ritirato solo dopo migrazione dei DTO di creazione e dei chiamanti che
inviano createdAt, non facendo fallire silenziosamente i client esistenti.
La rete continua a rifiutare questi campi client, come da ADR 0053.

La voce conserva il proprio tombstone reversibile. Omissione di deletedAt
non e cancellazione, null esplicito ripristina tramite PUT e CAS; la forma
vuota storicamente ammessa dal normalizzatore resta compatibilita di clear.
DELETE locale resta soft-delete, con motivo/timestamp predefiniti della
superficie e nessuna cancellazione fisica. Il vocabolario non cambia:
ripristinare una voce resta entry.updated, non un evento inventato.

### Decisioni su stato del padre e budget del corpo

Il raccordo con il Chief del 26 settembre rende esplicito, prima del codice
dipendente, il rifiuto 404 per padre mancante o tombstoned su tutte le otto
mutazioni. E una decisione di consolidamento motivata da ADR 0066, non la
pretesa che tutti gli handler precedenti gia la applicassero. L'ammissione
avviene nella stessa transazione di scope, currentness, modifica e audit.
Le guardie di ruolo/scope precedenti restano prima della lettura del body e
non rivelano nuova informazione di esistenza al chiamante non ammesso.

Un padre solo isArchived resta ammesso. PUT deletedAt:null con CAS puo
ripristinare la voce quando il padre e attivo: non ripristina implicitamente
il paziente. Anche l'idempotenza del create rete segue prima l'ammissione
corrente del padre e lo scope; il replay identico di una voce non concede
accesso a un padre ora eliminato e non ripete effetti o audit. Le prove
baseline/candidato mostrano espressamente questa variazione e le ordinazioni
fra tombstone del padre e scrittura del diario, senza equiparare un singolo
processo HTTP a tutte le forme di concorrenza del database.

La rete conserva il tetto gia governato di 4 MiB (ADR 0124). Le sei mutazioni
locali introducono un NUOVO limite specifico di **4.194.304 byte (4 MiB)**,
scelto per questa famiglia di payload clinici nello stesso ordine di grandezza
della rete, non ereditato dal ripristino amministrativo di 64 KiB.
In precedenza gli inviluppi locali non avevano un massimo governato; richieste
superiori prima ammesse ora ricevono 413. Non e stato svolto un censimento
dei client reali. Payload cifrati entro il tetto sono preservati senza tagli
o normalizzazioni del lettore.

Il reader canonico in modalita request-json interviene dopo i gate pertinenti.
413 su eccesso dichiarato o effettivo prima degli effetti; 400 su forma/JSON/
proprieta non ammesse, conservando gli altri errori contrattuali della
superficie. Nessun nuovo limite temporale o di operazioni simultanee.
Le prove coprono confine esatto, UTF-8/chunk, Content-Length assente o
fuorviante, rifiuti senza effetti e compatibilita dei campi temporali del
client, riusando le prove valide del reader. Timestamp invalidi non vengono
accettati tramite l'adapter locale e createdAt non diventa autorita client.

## Estensione C05: terapie ordinarie (26 settembre 2026)

### Baseline e perimetro

La baseline su snapshot locale a 70 percorsi osserva otto mutazioni: POST,
PUT e DELETE Web; POST, PUT e DELETE v1 locale; POST e PUT paired. Nei
16 casi di audit INSERT FAIL/IGNORE la modifica riesce senza evento; gli
otto casi ordinari hanno un evento. Sono 160 osservazioni sintetiche sugli
handler reali e SQLite, con seam di autenticazione dichiarati: non sono una
prova HTTP di ammissione ne una qualifica clinica.

Questa estensione riguarda soltanto le terapie ordinarie. Smart import,
writer documentali governati, SQLite nativo diretto, osservazioni e checkup
restano fuori. Non estende alle terapie l'idempotenza del diario.

### Decisione atomica e compatibilita

Due operazioni specifiche per create e update raccolgono nella stessa
transazione sincrona IMMEDIATE identita/scope, versione corrente, modifica
con esattamente una riga interessata e audit obbligatorio. Nessun await,
connessione audit separata o successo anticipato. Audit fallito/ignorato e
mutazione ignorata dopo il controllo corrente causano rollback. Gli adapter
mantengono sessione Web, token locale e capability/sessione/scope paired.
L'attore e la superficie audit Web derivano dalla sessione ammessa: un
bearer o un header aggiunto non cambiano l'attribuzione.

Le versioni sono interi positivi sicuri con incremento sicuro. Il conflitto
mantiene lo snapshot PHI-safe della terapia. Identificativo esplicito non
stringa o vuoto: 400; identificativo opaco valido preservato, generazione
solo se omesso. Identificativo gia occupato: 409 senza effetti su tutte le
superfici, anche con payload identico; non si introduce un replay 200.
changedFields contiene soltanto nomi di valori normalizzati e applicati,
mai contenuti clinici o proprieta estranee.

Un inviluppo specifico rifiuta JSON null, array, primitivi, malformato e
proprieta proprie non ammesse prima degli effetti. I normalizzatori condivisi
con altre famiglie non vengono cambiati. Testi, dosaggi, codici, status e
ciphertext conservano la rappresentazione ammessa; nessuna interpretazione
clinica. Rete: restano i divieti AI/document-derived e timestamp client, e
il requisito ENC solo per motivation e deletionReason. Un errore di forma
non deve aggirare questi divieti.

La compatibilita temporale e distinta: Web POST/PUT mantengono l'orario host;
le chiavi createdAt/updatedAt del create e updatedAt dell'update inviate dai
client correnti sono ammesse e validate, ma non applicate. V1 create usa
l'orario host, mentre v1 update conserva updatedAt client gia previsto.
Date numeriche finite restano soggette al normalizzatore della superficie,
non vengono uniformate arbitrariamente; booleani, oggetti e date non valide
sono rifiutati. Null/forma vuota per endDate conserva il clear esistente.

PUT v1/paired conserva soft-delete e restore con CAS; null/forma vuota
esplicita di deletedAt segue il clear gia previsto. PUT Web NON acquisisce
queste capacita e rifiuta i campi tombstone estranei. DELETE Web/v1 resta
soft-delete, con i motivi predefiniti e gli errori contrattuali della
superficie. Un restore resta therapy.updated, non un nuovo tipo di evento.

### Decisioni concordate sul padre e sul corpo

Il Chief ha concordato il 26 settembre, prima del codice dipendente, il 404
per padre mancante o tombstoned su tutte le otto mutazioni. La baseline mostra
che non era una regola uniforme: create Web/v1 gia rifiutavano il padre
cancellato, mentre rete e update/delete locali potevano scrivere. Il controllo
avviene nella stessa transazione di scope, currentness, mutazione e audit.
Le guardie di ammissione precedono il body e restano prima di ogni rivelazione
di esistenza o conflitto. Un padre solo archived e ammesso; restore della
terapia non ripristina il paziente. Duplicate create409 segue l'ammissione
pertinente anche quando l'identificativo esiste fuori scope.

E concordato un NUOVO cap locale specifico terapia di **4.194.304 byte**
(4 MiB) sulle sei mutazioni Web/v1. Non era un limite locale gia governato:
inviluppi maggiori prima non limitati ora ricevono 413. La rete conserva il
tetto gia previsto da ADR 0124. L'atlante dei client correnti non e un censimento
dei consumatori esterni e non prova compatibilita universale.

Si usa il reader canonico request-json dopo i gate. Il cap e inclusivo, in
byte UTF-8; eccesso dichiarato o effettivo produce 413 prima degli effetti.
Header assente o fuorviante non evita il conteggio effettivo. Nessuna troncatura,
nuovo limite di durata o numero di operazioni simultanee. JSON/shape/campi
non ammessi sono 400, mantenendo gli errori contrattuali pertinenti. I campi
timestamp client gia ignorati erano accettati anche se invalidi: validarli e
una nuova restrizione esplicita, non una garanzia storica, e non trasferisce
al client il controllo dell'orologio Web o della creazione locale.

Le 36 osservazioni aggiuntive sulle date conservano la distinzione: Web
startDate numerico zero e ammesso; endDate zero crea null nel POST e l'epoca
nel PUT, come prima. V1/rete rifiutano gli zero con Invalid startDate/endDate;
null e forma vuota di endDate mantengono il clear. Queste differenze non
vengono eliminate per facilitare il riuso del diario.


## Estensione C05 — osservazioni ordinarie (26 settembre 2026, candidato locale)

La baseline sui sei handler Web/API-v1 e sui due handler paired osserva
sedici risposte di successo con modifica persistita e nessun evento quando
il sink audit fallisce o ignora l'inserimento. Otto controlli normali producono
la modifica e un evento. Le fixture sono sintetiche; i gate di autenticazione
nella baseline sono sostituiti esplicitamente e non attestano l'ammissione HTTP.

### Confine transazionale e collegamento locale

Le otto operazioni ordinarie convergono su un owner specifico delle
osservazioni. La transazione sincrona IMMEDIATE comprende identita del
paziente e dell'osservazione, scope paired, versione corrente, eventuale
collegamento esplicito, mutazione con esattamente una riga e audit richiesto.
Un errore o un inserimento audit ignorato annulla anche dati e versione.
Nessuna risposta di successo precede il commit e nessun secondo writer
best-effort sostituisce quello transazionale. L'attore Web proviene dalla
sessione ammessa, non da bearer o header aggiunti dal chiamante.

Un paziente mancante o cancellato produce 404 senza effetti; un paziente
solo archiviato resta ammesso. La regola vale per tutte le otto mutazioni,
conservando autenticazione e scope prima di rivelare esistenza o conflitto.
Il ripristino esplicito di una osservazione non ripristina il paziente.
Il conflitto di versione conserva lo snapshot PHI-safe esistente.

Il collegamento servicePrescriptionItemId di ADR 0079 resta esclusivo delle
route Web. Se applicato, esistenza dell'item e identita del paziente vengono
rivalidate nella stessa transazione; item assente o di un altro paziente
mantiene 422. Null o stringa vuota espliciti rimuovono il collegamento,
l'omissione lo conserva. Nessuna modifica al registro futuro di ADR 0082,
allo schema o ai writer document-derived/direct-native.

### Semantica conservata e prova richiesta

I normalizzatori condivisi non cambiano: value ammette numero finito o testo
non vuoto, anche qualitativo; LOINC e UCUM restano i sistemi previsti, senza
nuova interpretazione clinica o validazione dei cataloghi. refLow, refHigh e
refText conservano stringhe nullable. Source conserva manual/ai_suggestion:
create assente/null/vuoto usa manual, update null/vuoto cancella il valore.
Le route Web PUT mantengono soft-delete e restore gia presenti, diversamente
dalle terapie Web. CreatedAt/updatedAt della creazione locale usano l'orario
host; updatedAt locale in PUT resta applicabile; la rete rifiuta timestamp
client. Note e motivo della cancellazione paired restano cifrati ENC.

Sono richieste prove SQLite reali di rollback audit e mutazione ignorata,
versione/scope/padre/collegamento e compatibilita degli input, seguite da
ammissione HTTP reale sulle superfici interessate. La guardia strutturale
attesta il collegamento dei delegate e l'ordine mutazione/audit, non sostituisce
queste prove. La UI Web espone soltanto creazione e cancellazione: PUT e restore
vanno provati tramite la superficie che li offre, senza inventare controlli UI.

### Decisioni contrattuali concordate prima dell'implementazione

Il raccordo con il Chief of Staff approva un NUOVO cap locale di **4.194.304
byte** sulle sei mutazioni Web/v1. Il reader canonico request-json opera dopo
l'ammissione: il tetto inclusivo conta i byte UTF-8 effettivi e risponde 413
senza effetti oltre soglia. La rete conserva il limite esistente di ADR 0124.
Nessuna troncatura, promessa di compatibilita universale o limite aggiuntivo
di durata/inflight deriva da questa decisione.

Il payload deve essere un oggetto JSON con sole proprieta proprie supportate
per operazione e superficie. Le proprieta sconosciute o non supportate sono
400, incluso servicePrescriptionItemId su v1/rete anche se null: prima il
campo veniva ignorato, quindi il rifiuto e un cambiamento esplicito. L'ID di
creazione omesso puo essere generato; se presente deve essere una stringa non
blank, senza rigenerazione silenziosa o obbligo UUID per gli ID opachi validi.
La versione deve essere un intero sicuro positivo ancora incrementabile.
Booleani, array e oggetti non sono date valide; non vengono ampliate altre
semantiche valide. CreatedAt/updatedAt locali di creazione sono validati ma
ignorati: la baseline accettava anche valori invalidi, quindi la validazione
e una nuova restrizione. UpdatedAt locale PUT rimane applicabile; i timestamp
client rete restano respinti. L'appendice isolata conferma che le chiavi
id/patientId/createdAt locali in PUT venivano ignorate anche se invalide.
Il raccordo conclusivo approva 400 quando una di queste chiavi e presente
nel PUT Web/v1: e una nuova restrizione, non una regola storica. Nessuna chiave
del body cambia identita o autorita risolta dal percorso e dall'host.
La precedenza 404 per PUT locale di osservazione assente, prima della
validazione dei campi del dominio, resta conservata; un preflight non
sostituisce il riesame della stessa identita nella transazione.

Un ID di creazione gia occupato produce 409 sulle tre superfici, anziche il
500 osservato. Il controllo segue ammissione, scope e padre corretti; non
anticipa informazioni su un ID fuori scope, non scrive dati/audit e non
introduce replay200. Per Web PUT che applica un deletedAt nonnull l'evento
e observation.deleted, anziche il precedente observation.updated. Restore
esplicito null rimane observation.updated. La scelta dipende dal campo
normalizzato effettivamente applicato, non dal tombstone gia persistito:
omissione, null e nuovo tombstone restano distinti. Nessun evento restored.

Queste decisioni sono specifiche della coorte osservazioni e non dichiarano
chiusura globale di C05, pubblicazione o accettazione clinica.


## Coorte checkup ordinari: atomicita richiesta (26 settembre 2026)

La baseline dedicata comprende otto mutazioni Web, API v1 locale e rete
paired, 390 osservazioni sintetiche e tre processi isolati per gli ID blank.
I sedici guasti audit FAIL/IGNORE lasciano oggi la mutazione riuscita senza
evento; i tre INSERT IGNORE possono produrre successo e audit senza riga.
La caratterizzazione non attesta autenticazione HTTP o accettazione clinica.

Le otto mutazioni convergono su un owner specifico dei checkup. Una transazione
sincrona IMMEDIATE contiene identita del record e del paziente, scope paired,
padre attivo, versione corrente, scrittura di esattamente una riga e audit
richiesto. Un audit fallito o ignorato, oppure una scrittura di dominio ignorata
dopo l'ammissione, annulla dati, versione ed evento e non restituisce successo.
Il conflitto di versione resta 409 con lo snapshot PHI-safe esistente.

Paziente assente o cancellato produce 404 senza effetti; l'archiviazione da sola
non blocca la scrittura. Il ripristino esplicito del checkup non ripristina il
paziente. Web aveva gia un predicato SQL di padre attivo: il nuovo owner deve
conservarne la protezione, non presentarla come nuova per questa superficie.
L'attore Web viene dalla sessione ammessa, non da header aggiunti dal chiamante.
Create produce checkup.created; update e restore checkup.updated; un deletedAt
non nullo effettivamente applicato produce checkup.deleted, come gia previsto.
Omissione, null esplicito e tombstone sono distinti.

Riconciliazione documentale della sola coorte checkup: questa decisione Accepted,
integrata in `34719db232801ae29bba72ed9aad2c0533041901` il 26 settembre 2026,
supersedes l'esito race-specifico 409 con snapshot mancante descritto in
[`docs/web-patient-edit-and-analytics-085.md`](https://github.com/Wulfgardr/mediflow/blob/4c7f140ff1becd9066ff45fabdf1862bcd14fd9c/docs/web-patient-edit-and-analytics-085.md), sezione «Seconda revisione combinata:
disponibilità del genitore», integrata in
`4f2aa312c9404a3f2b5118bde165851c379a28cc` il 5 settembre 2026. La spiegazione
storica resta conservata in quel documento, nella storia Git. Una cancellazione gia committata
al riesame transazionale del padre restituisce 404 senza effetti sul figlio o
sul suo audit; una connessione concorrente non puo committare durante il writer
lock IMMEDIATE. Il conflitto di versione del figlio disponibile rimane 409.
La riconciliazione adegua documenti e fixture al comportamento corrente, senza
modificare produzione, schema, locking o contratti di altre coorti.

Questa tranche non introduce una migrazione degli input. Restano invariati i
normalizzatori condivisi e le differenze osservate tra superfici: Web POST
ammette date numerica zero e source testuale libera; v1/rete conservano le
proprie regole. Restano gli alias di stato done/canceled, gli orari host della
creazione locale, updatedAt locale in PUT, i gate ENC e di provenienza paired,
la precedenza 404 locale prima della validazione dei campi e 400 di rete prima
del lookup. Non si introducono cap locali, whitelist, nuove restrizioni ID,
nuova risposta per duplicati, rifiuto di campi prima ignorati o modifiche al
seeder. Le anomalie di input caratterizzate sono lavoro separato, non prova
di compatibilita universale ne difetti dichiarati risolti da questa tranche.

Sono richieste prove SQLite reali dei sedici rollback audit, delle otto
mutazioni ignorate, dei successi e delle negazioni per padre/scope/versione;
prove HTTP reali delle superfici e UI per le azioni effettivamente esposte.
La guardia strutturale verifica delega e ordine mutazione/audit, non sostituisce
le prove comportamentali. Restano esclusi writer document-derived, direct-native
e headless, schema database, CRUD generico, pubblicazione e accettazione clinica.

### Identità create checkup (9 ottobre 2026)

Questa correzione separata sostituisce la conservazione degli input ID e della
risposta duplicati della tranche atomica precedente. Nei POST Web, v1 locale e
paired, solo l'omissione dell'ID autorizza la generazione di un UUID. Un ID
fornito deve essere stringa non vuota dopo trim; altrimenti la risposta è 400
prima della scrittura, senza rigenerazione silenziosa. Gli ID opachi validi
restano invariati, senza imporre formato UUID o una nuova normalizzazione.

Il core verifica l'ID duplicato nella transazione IMMEDIATE, dopo padre attivo
e scope paired: restituisce 409 senza dati del record esistente, nuova riga o
nuovo audit. La precedente risposta 500 diventa quindi un conflitto esplicito;
non viene introdotto replay idempotente. Padre non ammesso e scope errato
conservano 404. Date, ENC, lifecycle, versioni e attribuzione audit non cambiano.
OpenAPI 1.33.0 descrive la restrizione per la slice paired; il create v1 locale
resta nella lista implementation-only con nota di contratto.

### Correzione separata dei tipi data (9 ottobre 2026)

Il parser data condiviso accetta solo stringhe, numeri e istanze `Date`
valide: booleani, array e oggetti JSON non vengono convertiti implicitamente.
Nei checkup Web PUT, v1 locale POST/PUT e paired POST/PUT, un tipo non ammesso
raggiunge la risposta di validazione 400, prima della mutazione e
dell'audit, invece di diventare una data o causare un errore di coercizione.
Web POST aveva gia un controllo di tipo. Restano invariati i formati data
gia ammessi, omissione e null, le precedenze di validazione, i timestamp host
e le differenze sul numero zero: Web POST lo ammette, il parser condiviso
lo rifiuta. Non cambia il contratto di autenticazione o di atomicita.


## Coorte prescrizioni protesiche ordinarie (27 settembre 2026)

WUL-720 estende il confine di audit obbligatorio alle cinque mutazioni
esistenti: POST, PUT e DELETE Web; POST e PUT della rete paired. La baseline
`d73b46228` esegue l'audit dopo la modifica e il wrapper paired intercetta
gli errori; le prove SQLite devono caratterizzare gli effetti prima della
correzione. Il catalogo protesico, le prestazioni e i loro item rimangono
famiglie distinte. Non si aggiungono DELETE paired, API locali v1 o writer
headless.

Il writer protesico conserva normalizzazione e adapter attuali. La decisione
di ammissione, il controllo della versione, la mutazione di esattamente una
riga e l'evento obbligatorio avvengono nella stessa transazione sincrona
IMMEDIATE. Il paziente deve esistere e non essere eliminato; l'archiviazione
da sola non impedisce l'operazione. La relazione paired con l'ambulatorio
viene riletta dentro la stessa transazione, anche per PUT. Identita e scope
provengono dal contesto ammesso, mai da campi aggiunti dal chiamante.

Una versione obsoleta mantiene il conflitto 409 e lo snapshot minimizzato
esistente; una risorsa o un padre non disponibile produce 404 senza effetti.
Un errore o inserimento ignorato dell'audit annulla l'intera mutazione. Anche
una scrittura di dominio ignorata dopo l'ammissione e un errore di integrita,
non un successo o un conflitto di versione fittizio. Il DELETE host resta
fisico e il suo audit conserva la versione rimossa: non si introduce una
nuova cancellazione logica o un replay idempotente.

Eventi, attore derivato dalla sessione, superficie e flag paired restano
riconoscibili. L'audit contiene soltanto nomi dei campi, classificazioni
ammesse, identificativi tecnici e versione; nessun testo clinico o ciphertext.
Normalizzatori, omissione/null, campi ignorati, date, limiti del corpo e
risposte dei duplicati restano quelli attuali. I residui del contratto di
input generale restano in WUL-720; questa coorte non ne dichiara la chiusura.

Le prove richieste comprendono successi e riletture, cinque rollback per
ciascun guasto audit FAIL/IGNORE, DML ignorata, scope/versione/padre, retry e
concorrenza, adapter reali e percorso Web ordinario. La review indipendente e
i gate integrati completano la candidata locale; non attestano una release
o un deployment clinico.


## Coorte prescrizioni prestazioni e item ordinari (27 settembre 2026)

WUL-720 applica il confine C04 alle dieci mutazioni gia esistenti: POST, PUT
e DELETE Web di prescrizione e item; POST e PUT paired di entrambi. I writer
document-derived e le transizioni con Clinical Commit Receipt conservano i
propri contratti. Nessuna nuova operazione paired, v1 locale o headless.

Una transazione sincrona IMMEDIATE comprende riesame del paziente non
eliminato, identita coerente item/prescrizione, scope paired, versione,
mutazione e audit obbligatorio. Un paziente solo archiviato resta ammesso.
Per un item, il padre deve esistere e riferirsi allo stesso paziente. Scope
e identita derivano dal contesto ammesso e dalle righe lette, non da nuove
proprieta del payload. Stato mancante/non disponibile restituisce 404;
versione obsoleta mantiene 409 con lo snapshot esistente.

Guasti o inserimenti ignorati dell'audit annullano dati e versione. DML
ignorata dopo l'ammissione causa errore di integrita; non diventa un successo
o un conflitto fittizio. DELETE prescrizione conserva la cancellazione
fisica e la cascata degli item sotto la versione dell'aggregato; la mancata
rimozione di un figlio annulla tutto. L'audit di DELETE conserva la versione
rimossa, senza nuovi eventi per ogni figlio o replay della risposta.

Attore e superficie derivano dall'host; audit minimizzato e compatibile,
nessun valore clinico. Il retry PUT con versione precedente resta conflitto:
dopo risposta persa occorre rileggere, non ripetere alla cieca. Restano
invariati normalizzatori, ciphertext, omissione/null, campi ignorati, date,
limiti del corpo e risposta dei duplicati. Quei residui restano WUL-720.

Le prove devono osservare baseline e candidato su SQLite reale, guasti
audit FAIL/IGNORE e DML ignorata per le dieci mutazioni, cascata, concorrenza,
negazioni e rilettura. Adapter HTTP reali e percorso Web sintetico completano
la prova; review indipendente e CI sono richieste prima del merge. Questa
coorte non chiude WUL-720 e non qualifica la release o il deployment clinico.


### WUL-720 — ambulatori e svuotamento del contenitore di prova (27 settembre 2026)

Le otto operazioni esistenti di creazione, modifica, cancellazione e svuotamento
ambulatorio, su Web host e client paired, adottano lo stesso confine sincrono
`IMMEDIATE` per lettura della versione, modifiche e audit obbligatorio. Non sono
introdotte operazioni Headless o capability; i controlli delle route restano
invariati, incluso il vincolo amministratore per lo svuotamento. La capability
paired mantiene la sua autorità sugli ambulatori, senza trasformarla nello scope
paziente della singola cartella.

- L'evento `ambulatory.created`, `ambulatory.updated`, `ambulatory.deleted` o
  `ambulatory.cleared` deve essere persistito prima del commit. Le modifiche
  indirette del predefinito producono `ambulatory.updated` per ogni ambulatorio
  superstite interessato, con la versione risultante e il solo campo
  `isDefault`; il fallimento di qualsiasi evento annulla l'intera operazione.
- Ogni DML ammesso verifica la cardinalità attesa. Un comando ignorato dopo una
  modifica precedente causa rollback, non un conflitto restituito dopo un
  commit parziale. Le richieste già obsolete conservano il risultato 409 senza
  modifiche. Formati, normalizzazione e payload di risposta restano invariati.
- Lo svuotamento conserva il contratto di ADR 0066: solo ambulatori di prova,
  selezione dalla membership, preservazione di ogni paziente con appartenenza
  anche a un ambulatorio operativo (tipo nullo incluso), tombstone dei soli
  pazienti attivi esclusivamente di prova, figli intatti e cancellazioni
  pregresse inalterate. La colonna legacy non seleziona i pazienti.
- Versione dell'ambulatorio, tombstone, rimozione delle membership, un
  `patient.deleted` per paziente effettivamente cancellato e l'evento
  `ambulatory.cleared` appartengono alla stessa transazione. La cardinalità
  della rimozione delle membership deve corrispondere alle righe selezionate.
  Un errore sul secondo paziente o sul suo audit annulla anche il primo.
- L'audit deriva attore e superficie dal contesto autenticato; conserva i flag
  paired, non accetta la superficie dichiarata dal chiamante e non include
  nomi, indirizzi, descrizioni o dati clinici. La versione di un elemento
  rimosso è quella precedente; per aggiornamenti e svuotamento è quella
  risultante. Il tombstone paziente conserva la versione pre-rimozione già
  prevista dalla tassonomia.

Le prove di accettazione usano SQLite reale e dati sintetici: guasti audit
`FAIL`/`IGNORE`, DML ignorato su righe principali e secondarie, versioni obsolete,
retry deliberato, predefinito e fallback, casi di membership e percorsi Web e
paired. Questa coorte non completa gli altri domini o la normalizzazione
complessiva degli errori richiesta da WUL-720.

## C05-B — Duplicazione con snapshot e intento consumabile (WUL-720)

`POST /api/patients/duplicate` è una scrittura Web autenticata. Il body JSON
limitato a 256 KiB richiede `patientIds`, `patientVersions` con una versione
positiva per ciascun ID normalizzato e nessuna chiave estranea,
`sourceAmbulatoryId`, `targetAmbulatoryId` e `duplicateIntentId` UUID. Il token
è normalizzato in minuscolo, così la variazione di case non crea un altro
intento. Body o binding invalidi ricevono `400`; body eccessivo `413`.

Nella stessa transazione SQLite IMMEDIATE il writer rifiuta con `409` ogni
token già consumato, indipendentemente dal body del retry. Per un intento
nuovo verifica target, pazienti attivi e appartenenza di tutto il batch
all'ambulatorio sorgente (`404` se mancanti), poi tutte le versioni osservate
(`409` con il conflitto paziente esistente). Nessuna di queste risposte consuma
il token o modifica righe cliniche, membership o audit. La policy del tipo di
ambulatorio target resta invariata; il server non introduce un vincolo
`type=test`.

Il commit inserisce il token in `patient_duplicate_intents`, poi UUID nuovi
per i cloni, membership target e un evento `patient.created` per clone. Campi
ENC, versione originale copiata, primary target e risposta iniziale
`{success:true,count}` restano invariati. Qualsiasi guasto DML/audit annulla
anche il token e consente un nuovo tentativo. Il token contiene soltanto ID e
timestamp: nessun riferimento paziente, attore o dato clinico. Non ha FK sui
cloni né cleanup automatico; cancellare i cloni non riabilita il retry.
La risposta a un replay resta `409`, non una replica del successo originario.

Il clipboard genera l'intento una sola volta al copy/cut, insieme allo snapshot
locale delle versioni. Il ramo duplicate invia sorgente, versioni e intento;
errori e retry li conservano, senza riletture implicite. Clear/successo svuota
il clipboard. I rami live assign/move conservano il proprio contratto.
Il hook e l'helper hanno prove dirette, ma non risultano collegati a un
consumatore UI nella revisione di questa coorte: ciò non attesta una funzione
visibile consegnata.

Il guard di bootstrap crea la tabella sia negli archivi nuovi sia in quelli
precedenti. Le prove SQLite verificano parità fresh/upgrade, rollback sul
secondo audit, conflitti batch, replay dopo cancellazione cloni e preservazione
dello snapshot nei caller. La protezione replay è locale all'archivio corrente.
Il formato backup applicativo non esporta questi token: un restore nello
stesso archivio conserva i token locali, mentre un import in un archivio nuovo
non ricostruisce i consumi precedenti. Restore/swap a una storia precedente e
portabilità dei token restano un residuo C15 esplicito; questa coorte non
modifica il restore né promette protezione attraverso tali operazioni.


## C05-M — Preview e CAS amministrativo migrate-m2m (WUL-720)

`GET /api/system/migrate-m2m` legge in una transazione coerente i pazienti con
primario non vuoto e senza alcuna membership, includendo i tombstone secondo
ADR0066. Restituisce `{success:true,dryRun:true,total,snapshot:{candidates}}`.
Ogni candidato contiene soltanto `patientId`, `patientVersion`,
`primaryAmbulatoryId`, `ambulatoryVersion`. Nessun campo clinico è esposto.
Il primario deve esistere; le versioni devono essere interi positivi safe e
quella paziente deve essere incrementabile (MAX escluso). Un candidato non
ammissibile produce `409`, senza una preview parziale.

Procedura operativa API (non è una UI consegnata):

1. Con sessione Web admin, inviare GET e ispezionare l'intero `snapshot`.
2. Inviare quell'oggetto `snapshot` come body JSON del POST sullo stesso URL.
   Non inviare il wrapper della risposta GET e non aggiornare implicitamente
   versioni o candidati dopo una modifica interposta.
3. Su `409` fermare il tentativo: una nuova GET e una nuova decisione esplicita
   sono necessarie per approvare uno snapshot diverso.

Il POST richiede oggetti/campi esatti, ID non vuoti, versioni numeriche safe e
nessun ID paziente duplicato; ordine dei candidati irrilevante. Body assente,
malformed, null, array, campi extra o binding invalidi ricevono `400`.
Il limite request-json è 65536 byte UTF-8. GET misura il JSON compatto dello
snapshot destinato al POST e restituisce `413` con limite esplicito quando
non entra: nessun troncamento, batching o esecuzione parziale è disponibile.
Il wrapper della preview non fa parte del payload di esecuzione misurato.

Nella IMMEDIATE il POST rilegge tutti i candidati e confronta insieme esatto,
versioni paziente, primari e versioni ambulatorio prima di qualsiasi effetto.
Mismatch `409`; poi insert membership, bump versione/updatedAt e audit
obbligatorio condividono il commit. La risposta `{success:true,migrated,total}`
resta invariata. Un vecchio snapshot dopo commit riceve `409`; anche rimuovere
nuovamente una membership non riabilita le versioni precedenti. Una nuova
preview vuota può essere eseguita come no-op senza eventi.

GET e POST richiedono `isWebAdminSession`: il precedente POST controllava
soltanto il ruolo admin; ora native/system admin non ereditano questa
manutenzione Web. È l'allineamento alla policy amministrativa Web esistente,
non un ampliamento di autorità. Non risultano caller UI/Swift o script
operativi collegati: i consumer repository aggiornati sono i test diretti.

Questa coorte non introduce token persistenti. Eliminazione e ricreazione
dello stesso ID/versione (ABA), restore C15, purge e fix-orphans restano
residui distinti. Le prove SQLite nella suite membership coprono successo,
stale/interposto, target, rollback audit, tombstone, ultimo incremento safe,
input/auth e preview oltre limite; non attestano quei residui.


Raccordo degli oracoli delle coorti precedenti: il test statico soft-delete
registra i quattro lookup esatti dell'identità create (due rami Web, uno
local-v1 e uno paired), ciascuno con molteplicità uno. Includono volutamente
i tombstone per impedire il riuso dell'ID dopo l'ammissione. L'oracolo clear
segue ora la delega route/core (`result.value`/`result.status`) e il loop di
audit sui pazienti effettivamente cancellati logicamente, conservando controllo
del tipo test, stale version, versione audit e divieto hard-delete. I negativi
AST per sostituzione/duplicazione e le prove SQLite di famiglia non cambiano.
Questo raccordo test/documenti non modifica la produzione delle coorti già
revisionate e non qualifica automaticamente tutti gli altri lookup del guard.

Le ulteriori classificazioni esatte del medesimo guard comprendono: lookup
SISS del parent con rifiuto immediato del tombstone; GET e POST fix-orphans
separati (uno ciascuno), amministrativamente comprensivi dei tombstone;
lookup POST purge con controllo tombstone/versione nella IMMEDIATE; lookup
clear dei soli membri residui selezionati, inclusi tombstone già presenti,
per invalidare la vecchia autorità membership senza riscrivere il lifecycle.
Ogni fingerprint ha molteplicità uno. Nessun pattern generico o modifica allo
scanner è introdotto; restano le prove negative e il divieto di hard delete.


## C05-M — Purge con versione paziente osservata (WUL-720)

La purge resta un'operazione globale riservata alla sessione Web admin:
nessun ambulatorio target o cookie di scope viene aggiunto. Il GET esistente
legge nella stessa transazione paziente e conteggi figli; espone anche
`version` e `deletedAt` ISO/null. Può descrivere un paziente attivo, ma ciò non
ne autorizza la purge. Il POST richiede `patientId` e `version` osservati:
versione assente, non numerica, non positiva, frazionaria o unsafe produce
`400`; resta il parser JSON oggetto limitato a 65536 byte (`413` oltre limite).
MAX_SAFE_INTEGER è valido perché questa operazione elimina senza incrementare.

Dopo lookup e controllo tombstone nella IMMEDIATE, la versione stale produce
`409 VERSION_CONFLICT` prima del cascade: nessun cambiamento a dati/audit e
nessuna revoca locator. Successo, cascade, DELETE condizionato e audit restano
atomici; il replay dopo successo riceve `404`. Il rollback di un guasto dopo
l'ingresso nel cascade conserva invece la revoca locator conservativa già
prevista: non viene riattivata un'autorità invalidata.

Procedura API: GET con `patientId`, ispezione dei dettagli e conteggi, decisione
esplicita e POST `{patientId, version}` copiati dalla preview. Non aggiornare
la versione tramite un refetch implicito prima dell'invio o del retry. Su
conflitto serve una nuova ispezione e decisione. Non risultano consumer UI,
hook o Swift collegati a questa API; la descrizione non consegna una nuova
interfaccia o una doppia conferma UI. Endpoint fuori dal contratto v1.

Il CAS riguarda **la riga paziente, non uno snapshot dei figli**. I conteggi
GET sono coerenti all'istante della lettura, non precondizioni del POST. Nella
lettura circoscritta dei writer del cascade rimangono esempi espliciti di
mutazioni figlio senza rifiuto del parent tombstonato: PUT/DELETE Web allegati
controllano ID paziente e currentness dell'allegato; PUT/DELETE SISS controllano
ID paziente e versione handoff. Non incrementano la versione paziente.
I writer amministrativi di membership (fix-orphans/migrate/clear) includono
invece deliberatamente tombstone e incrementano la versione paziente. Questa
annotazione non è una ricognizione esaustiva né modifica tali policy; i core
ordinari entry/therapy/observation/checkup/PR/SP mantengono l'ammissione parent
attivo. ABA dopo ricreazione identica, C15 e fix-orphans restano distinti e
C05 complessivo non è chiuso da questa coorte.

La suite purge SQLite riusa fault audit FAIL/IGNORE, successo e replay e
aggiunge GET, stale senza revoca, binding versioni invalidi e versione MAX
safe. Il baseline stale accettava la cancellazione con `200` anziché `409`.

### C05-D — Identità create allegato Web (2026-10-10)

Il solo `POST /api/attachments` valida l'ID originale con lo schema attachment:
omissione genera UUID; null, tipo non stringa o stringa vuota dopo trim danno
400 prima di currentness, insert e audit. Gli ID opachi validi sono conservati
byte per byte, senza trim. Il duplicato resta 409 dopo ammissione del parent
attivo. `optionalIdSchema` comune non cambia; upload paired e API v1 non
acquisiscono nuovi contratti. Prove nel parser API e nella famiglia SQLite
`lib/attachment-web-create-currentness.test.ts`, inclusa assenza di effetti
attachment/audit sui rifiuti.

## C05 — Esaurimento versione lifecycle, move e clear (WUL-720)

Nei percorsi qui delimitati, un incremento richiede una versione corrente
positiva, safe e strettamente inferiore a `Number.MAX_SAFE_INTEGER`.
MAX resta una versione osservata valida al parser: non viene trasformata in
input `400`, ma il tentativo di incrementarla riceve `409` senza effetti.
MAX−1 → MAX rimane consentito. Valori DB unsafe, frazionari o non positivi
non vengono incrementati. Ammissione, missing/scope e stale mantengono la loro
precedenza; dove esiste una versione attesa il conflitto usa il payload
canonico della relativa entità (expected e current possono coincidere).

Il controllo copre DELETE paziente Web/local-v1, DELETE/restore paired,
restore amministrativo, move batch e clear test-container. Il restore admin
non acquisisce un nuovo campo versione client: rifiuta la versione corrente
non incrementabile dopo lookup/tombstone, prima della scrittura. Move esegue
il controllo su tutto il batch dopo il precheck stale e prima della prima
modifica membership. I builder lifecycle rifiutano anche chiamate interne
non incrementabili, così non producono tombstone o restore con bump unsafe.

Clear verifica versione/tipo del contenitore e la sua incrementabilità;
l'helper seleziona e precontrolla tutti i pazienti che saranno tombstonati o
soltanto scollegati, inclusi tombstone esistenti. Se un paziente non può essere
incrementato, l'errore tipizzato esce dalla transazione: viene tradotto in
`409` soltanto dopo il rollback, annullando anche il precedente bump del
contenitore. Non si inventa una versione attesa client per quei pazienti.
Gli errori audit continuano a propagarsi e annullare l'intero commit.

Le prove sintetiche esistenti coprono baseline admin restore MAX (prima 200,
dopo 409), builder condivisi, rappresentanti Web/local-v1/paired, batch move,
clear con membro test-only/live/tombstonato e versione contenitore esaurita,
rollback audit e ultimo incremento safe. Non cambia alcun caller/UI.
Altre operazioni ambulatory (default/delete), fix-orphans, purge, C15 e ABA
restano fuori da questa correzione. La coorte non chiude C05 complessivo.


### C05 — Identità paziente ritirata dal purge (2026-10-10)

Il registro `patient_retired_ids` conserva l'ID opaco, senza FK né dati clinici.
Il purge ritira l'ID nella stessa transazione IMMEDIATE di cascade, cancellazione
e audit; un inserimento ignorato senza entry verificabile annulla l'operazione.
Una entry preesistente resta valida e non impedisce di completare un purge.
I create Web (legacy e fixed-preview), v1 locale e paired rifiutano con il
409 di conflitto esistente un ID ritirato, dopo ammissione di destinazione/scope.
Omissione UUID e rappresentazione degli ID opachi validi restano invariate.
Così la sequenza purge/ricreazione/replay non può creare una nuova incarnazione
del paziente sotto l'ID osservato dal vecchio PUT.

Schema tipizzato, guard runtime e SQL storico sono allineati. A ogni apertura
il guard importa soltanto gli ID non blank dei `patient.purged` riusciti con
subject type patient e subject ref stringa, conservando i byte originali;
la verifica dell'entry impedisce un backfill silenziosamente ignorato.
L'audit è fonte del backfill storico, non il ledger consultato dai create.
Purge anteriori senza eventi disponibili non sono ricostruibili. La qualifica
vale sull'archivio corrente attraverso riaperture; export/restore/sostituzione
con archivi anteriori restano nel confine C15, qui non qualificato.

## Emendamento 2026-10: aggiornamenti AIFA

`reference_data.aifa.updated` identifica tentativi e sostituzioni del catalogo
pubblico AIFA (ADR 0125). Il subject è `reference_data`, riferimento `aifa`.
Attore, superficie ed esito seguono l'envelope esistente. `aifaCatalog` nei
metadati ammette solo modalità `remote`/`manual`, manifest canonici prima e dopo
oppure null, e indicatore booleano di riduzione confermata. I manifest sono
metadati della fonte pubblica, senza informazioni sui pazienti. I tentativi
rifiutati hanno un reasonCode controllato; nessun errore grezzo della rete.
Sostituzione riuscita, manifest e audit condividono la transazione IMMEDIATE:
se l'evento non viene scritto, il catalogo precedente resta intatto. Un 304
registra l'assenza di modifiche senza sostituire i dati. Pulizia e importazione
legacy restano fuori dal perimetro di questo evento.

## WUL-973 · Come si registra un risultato da referto

La decisione su una visita o su un gruppo non basta per registrare una misura.
Nel dossier il medico controlla il risultato sul referto. Se intende riportarlo
in scheda lo inserisce in Parametri. Un invio rimasto in sospeso nel vecchio
dossier consente solo la rilettura. Il valore presente in scheda da solo non
prova l’esito di quell’invio.

Il vecchio dossier Web inviava `createdAt` e `refText` senza note anche quando
l’intervallo era nullo. Una richiesta manuale identica non si distingue dal
vecchio invio. La creazione Web in questa forma riceve 400 prima della
scrittura, anche con `source: manual`. Il modulo Parametri invia i limiti
numerici e omette `refText`. Questa verifica riconosce una forma nota della
richiesta. Non identifica la provenienza di un numero trascritto.

Nella rete abbinata `createdAt` era già escluso. Restano validi gli intervalli
di riferimento testuali senza nota e le etichette `manual` e `ai_suggestion`
previste dal contratto. Nessuna etichetta dimostra una conferma del medico o
autorizza un’importazione. La specifica 4.4.2 chiarisce il significato di
`source` senza cambiare i campi ammessi. La creazione con `document_review`
resta esclusa. Restano invariati i controlli sulla sede e sulla scheda e la
transazione che registra la misura e il relativo evento.

In Parametri una risposta conferma l’inserimento se ha stato 201, lo stesso
identificativo e versione 1. Se la risposta si perde, una misura uguale o un
conflitto sullo stesso identificativo non sono una ricevuta. Alla riapertura
il medico controlla il registro prima di decidere se inserire un altro valore.
