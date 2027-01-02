<a id="security-policy-mediflow"></a>

# Politica di sicurezza di MediFlow

MediFlow tratta **dati sanitari**. Ho scelto di permettere il lavoro in locale
per mantenere il controllo delle informazioni, sapendo che questo non elimina i
rischi legati all’accesso, alla conservazione e all’uso dei dati. Sicurezza e
privacy orientano le scelte del progetto fin dall’inizio.

Per capire come si accede all'archivio, parti da [chiavi e recupero](#chiavi-passphrase-e-recupero). Se lavori sui servizi AI, leggi le regole per [i provider remoti](#-provider-remoti-con-opt-in-obbligatorio). Chi trova un problema può seguire la procedura di [segnalazione](#-segnalazione-vulnerabilità).

---

## 📚 Riferimenti correlati

- [ARCHITECTURE.md](./ARCHITECTURE.md) (confini architetturali stabili)
- [docs/STATE_OF_THE_SYSTEM.md](./docs/STATE_OF_THE_SYSTEM.md) (stato del sistema e limiti operativi, con le rispettive date)
- [docs/topologia-dati-flussi.md](https://github.com/Wulfgardr/mediflow/blob/0652419dac144340a9340ee0d75ce89130941cec/docs/topologia-dati-flussi.md) (percorsi dei dati e confini di fiducia)
- [docs/walkthrough.md](https://github.com/Wulfgardr/mediflow/blob/0652419dac144340a9340ee0d75ce89130941cec/docs/walkthrough.md) (flussi operativi end-to-end)
- [docs/adr/](./docs/adr/README.md) (decisioni con impatto sicurezza)
- [docs/security-audits/](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/security-audits/README.md) (rapporti pubblici sanitizzati, legati a revisioni esatte, non sostituiscono questa policy)
- [docs/README.md](./docs/README.md) e [docs/markdown-index.md](./docs/markdown-index.md) (mappa e indice completo documentazione)

---

## 🔒 Principi di sicurezza fondamentali

Parto dall’uso locale: un’uscita verso il cloud è ammessa solo se è stata
implementata e documentata esplicitamente. Da questa scelta derivano quattro
vincoli, validi anche per le funzioni facoltative o accessibili soltanto dalla
macchina dell’operatore.

- **Local-first di default**: i percorsi cloud non si attivano implicitamente.
- **Cifratura a riposo**: i campi clinici sensibili devono restare cifrati lato client. Non presentare l’intero file SQLite come completamente zero-knowledge finché identificativi, metadati e backup non siano coperti dallo stesso perimetro documentato.
- **Privilegio minimo**: le API locali devono essere autenticate e il proxy deve ammettere solo le destinazioni autorizzate.
- **Nessun dato reale nella repository**: mai committare dati di pazienti, siano essi informazioni sanitarie o identificative (PHI/PII).

---

<a id="️-threat-model-alto-livello"></a>
<a id="-threat-model-alto-livello"></a>

## ⚠️ Minacce e limiti della protezione

La protezione deve considerare sia l’accesso dall’applicazione sia ciò
che può essere sottratto o letto fuori da essa. Assumo che un attaccante possa ottenere il file SQLite
(`medical.db`) rubando il disco, attraverso una perdita dai backup o accedendo
al filesystem. Assumo anche che possa leggere log, crash report e screenshot.

Anche il traffico localhost resta sensibile: per i client nativi evita HTTP
in chiaro quando possibile. Una pagina di un altro sito che ridiriga il proprio
dominio su 127.0.0.1 (DNS rebinding) non raggiunge le API: al confine del socket
una richiesta diretta in loopback con un `Host` diverso da `localhost`,
`127.x.x.x` o `[::1]` non riceve l'attestazione locale e riceve 421. Un alias
locale dichiarato (per esempio una voce di `/etc/hosts`) si aggiunge con
`MEDIFLOW_ALLOWED_HOSTS`, separato da virgole. Le richieste inoltrate dal proxy
TLS portano la sua prova e conservano il nome del dispositivo associato. Non sono ancora coperti né un sistema operativo
host completamente compromesso, per esempio da malware che registri i tasti e
acceda alla memoria, né attacchi mirati al dispositivo fisico mentre
l’applicazione è sbloccata.

---

## 🗄️ Protezione dati

### Dati a riposo (SQLite)

Il dato autorevole risiede in un singolo file SQLite nella directory dati di
MediFlow. Prima della scrittura, i campi sensibili vengono cifrati **lato
client**: è questa la protezione che il progetto può dichiarare, non
l’illeggibilità dell’intero database senza PIN. Una dichiarazione più ampia
richiede un ADR e una verifica dedicata.

Gli scrittori esistenti usano il formato:

```
ENC:<iv_b64>:<cipher_b64>
```

Per il diario clinico il server fa rispettare questo formato in creazione e modifica, sul writer Web come su `/api/v1` e sulla rete abbinata: rifiuta `title`, `content`, `metadata`, `attachments` e `deletionReason` se non sono buste `ENC:` complete, prima di qualunque scrittura. I valori assenti o nulli restano ammessi e i dati storici in chiaro non vengono riscritti finché non li si modifica. Sulla rete abbinata lo stesso controllo vale per le prescrizioni protesiche, le prescrizioni di prestazioni e le loro voci, sui campi elencati in `lib/backup-encrypted-fields.json`: l'app iPhone e iPad li sigilla prima dell'invio, il server rifiuta un valore non nullo che non sia una busta `ENC:` completa e i valori storici in chiaro restano leggibili. Le altre tabelle non hanno ancora questo controllo sul writer Web.

Il solo `attachments.data` della creazione del paziente da documento usa `ENC2:<wrap_iv_b64>:<wrapped_key_b64>:<iv_b64>:<cipher_b64>`, cifrato dal client con chiave casuale per file avvolta dalla master key e AAD dell’appendice di [ADR 0042](./docs/adr/0042-document-driven-new-patient-review-and-prudent-therapy-persistence.md); nome, percorso e altri campi mantengono `ENC:<iv_b64>:<cipher_b64>`, senza migrare gli allegati preesistenti.

### Decifratura fallita e conservazione del ciphertext

Se un campo `ENC:` o `ENC2:` non può essere decifrato, il Web mostra
«Contenuto cifrato non leggibile con la chiave di questa sessione.» e riconosce
anche il segnaposto storico `[LOCKED DATA]`. Durante un salvataggio il client
conserva il ciphertext disponibile; in una modifica parziale omette il campo
se il valore originale manca.

Prima di scrivere, i gestori server verificano i valori in ingresso dei campi
classificati in `lib/backup-encrypted-fields.json`. I gestori che già esigono
una busta cifrata rifiutano anche questi segnaposto. Gli altri rifiutano la
corrispondenza esatta con uno dei due segnaposto dopo aver tolto gli spazi
esterni. Il controllo non richiede la chiave al server. Ripristino da backup,
migrazioni e duplicazione di una riga esistente conservano i valori storici.

<a id="cancellazione-paziente-ed-erasure"></a>

### Cancellazione del paziente ed eliminazione dei dati

Il DELETE operativo rende reversibile la rimozione del paziente: registra un
contrassegno di cancellazione, o tombstone, controllando la versione, senza
eliminare fisicamente i dati. Per l’erasure GDPR ho previsto una procedura
amministrata dedicata, con dry-run ed esecuzione, accessibile solo da una
sessione admin web. La procedura registra `patient.purged`. Il ripristino
esplicito registra `patient.restored`.

Poiché i pazienti rimossi logicamente restano nei backup, una richiesta di
erasure deve comprendere anche gli artefatti già esportati. La purge non li
raggiunge. Nel ripristino portabile la destinazione conserva il registro dei
ritiri ed esclude i fascicoli già cancellati. L’anteprima e la ricevuta
indicano quanti ne ha esclusi. Il ripristino si ferma se la copia altererebbe
dati soggetti a un blocco di conservazione o se un deposito o lo storico
potrebbero riportare contenuto clinico di un fascicolo ritirato.

### Chiavi, passphrase e recupero

Per gli account v3 vale la policy dell'[ADR 0143](./docs/adr/0143-strong-unlock-credential.md):
passphrase da 15 a 128 caratteri, normalizzata senza troncamento, derivazione
PBKDF2-HMAC-SHA256 e chiavi distinte per involucro e verificatore. Il server
riceve il verificatore di accesso, non la passphrase. La master key sbloccata
resta non estraibile nella memoria del browser; ricaricare la pagina richiede
un nuovo sblocco. Non viene salvata in `sessionStorage` nel percorso v3.

Il kit conserva l'involucro di recupero, non la chiave di recupero: questa va
custodita separatamente, per esempio su carta. Il kit non è un backup dei
record. Cambio e recupero non ricifrano la cartella e invalidano le sessioni
precedenti. Il PIN distinto di conferma non avvolge la master key.

Gli account PIN precedenti restano un percorso transitorio dichiarato, con
avviso e adozione della passphrase. La bonifica conserva un avviso finché le
copie non sono verificate; non promette cancellazione fisica sicura su SSD.
I client nativi non aprono account migrati v3 prima della qualifica prevista.

La [matrice dei dati a riposo](./docs/data-at-rest-matrix.md) è la fonte per
campi in chiaro, copie e prerequisiti: la passphrase non cifra l'intero SQLite.
Il volume cifrato verificato e il backup di recupero cifrato sono controlli
separati, non una conseguenza della password.

> Ogni cambiamento del modello delle chiavi richiede prima un ADR.

---

## 🔌 API locali

Ho separato l’accesso della UI web da quello dei client nativi e dei
dispositivi abbinati all’host. MediFlow espone tre superfici API:

- `/api/*` (web UI): le operazioni riservate richiedono una sessione attiva e la prova della scheda o del client locale autenticato.
- Le API versionate `/api/v1/*` usano credenziali distinte per il client locale, i dispositivi abbinati e le operazioni riservate all’amministratore.
- `/api/v1/network/*` (home-base opt-in): richiede un dispositivo abbinato, o paired, e parte dalla sola lettura. Le scritture sono limitate a profilo/status paziente, diario, terapie, checkup e osservazioni. La protezione richiede credenziale del dispositivo e sessione dell’operatore

Regole minime:
- Non esporre endpoint sensibili senza autenticazione.
- Mantieni `/api/v1/*` stabile e retrocompatibile.
- Il bearer token locale non equivale a una sessione amministrativa umana:
  le route di sistema distruttive o amministrative richiedono una sessione Web amministrativa con la prova del client. In particolare audit, backup export/restore, backup scheduler,
  repair DB, purge e restore paziente non devono accettare
  solo il token locale.
- Le eccezioni che riconoscono il token fuori da `/api/v1/*` servono soltanto al supporto e all’avvio locale: cataloghi locali, settings/native bootstrap, proxy AI locale, controlli locali di salute e oscuramento dei dati identificativi e panoramica di rete. Non conferiscono privilegi amministrativi generali. Ogni nuova eccezione deve documentare perché non richieda una sessione admin web.

### Trasporto

La UI web usa HTTP su localhost. Il client nativo usa invece il proxy HTTPS
locale (`:3443`) e verifica il certificato atteso mediante certificate pinning
(vedi [docs/local-api-tls.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/local-api-tls.md)).

<a id="modalita-network-home-base"></a>

### Modalità network home-base

Il passaggio a `network-home-base` rende disponibili percorsi di rete espliciti,
non un accesso remoto generale. Restano valide le seguenti condizioni:

- il funzionamento locale predefinito non cambia: la modalità di rete richiede una scelta esplicita
- disattivare la modalità non revoca i pairing salvati: ogni token paired
  diventa inerte e le route del data plane rispondono
  `403 NETWORK_MODE_DISABLED` finché la modalità non viene riattivata
- Il dispositivo può usare il codice monouso dell’amministratore con `POST /api/v1/network/pairing-offers/redeem` sulla rete HTTPS.
- La richiesta iniziale su `POST /api/v1/network/pairing-intents` resta locale. Per confermare una richiesta o scollegare un dispositivo occorre una sessione Web di amministratore sul computer che ospita l’archivio. Il server verifica la prova del client, l’origine e la generazione dell’archivio. Rifiuta il token locale anche se accompagna una sessione valida.
- il primo data plane remoto (`/api/v1/network/patients*`) richiede sempre
  device paired + sessione operatore
- create, profilo, delete e restore del paziente rivalidano device, modalità,
  capability, sessione, operatore e scope nella transazione clinica `IMMEDIATE`.
  L'ammissione del body non garantisce il commit: una revoca già completata
  prima della transazione impedisce la scrittura e il relativo audit di successo.
- `PUT /api/v1/network/patients/{id}` richiede inoltre capability
  `network.replica.write-patient-profile` e `version`
- `/api/v1/network/patients/{id}/entries*` richiede capability diary dedicate,
  sessione operatore e `entries.version`. Abilita solo create/update/soft-delete
  del diario clinico
- `/api/v1/network/patients/{id}/therapies*` richiede capability terapia
  dedicate, sessione operatore e `therapies.version`. Abilita solo
  create/update/soft-delete delle terapie
- `/api/v1/network/patients/{id}/checkups*` richiede capability checkup
  dedicate, sessione operatore e `checkups.version`. Abilita solo
  create/update/soft-delete dei checkup
- `/api/v1/network/patients/{id}/observations*` richiede capability osservazioni
  dedicate, sessione operatore e `observations.version`. Abilita solo
  create/update/soft-delete delle osservazioni LOINC/UCUM
- per creare un allegato per un paziente del proprio ambulatorio, il dispositivo
  abbinato usa la sessione operatore e la capability `network.replica.write-documents`.
  Nome, percorso e contenuto del file devono essere cifrati. La lettura richiede
  la capability distinta `network.replica.readonly-documents`. Modifica e
  cancellazione degli allegati si eseguono sul Web locale. [ADR 0076](./docs/adr/0076-paired-document-domain-write-policy.md)
- restano esclusi cancellazione fisica remota, cataloghi, sincronizzazione per
  record, scrittura dei campi AI o derivati dai documenti e ripieghi automatici
  su percorsi alternativi

### Lockout autenticazione PIN

La policy canonica è definita in [docs/adr/0017-auth-lockout-policy.md](./docs/adr/0017-auth-lockout-policy.md).

- Si applica a `/api/auth/login`, condiviso tra lock screen web e unlock macOS.
- Soglia: `5` tentativi falliti nella stessa finestra di `15 minuti`.
- Durata lockout: `15 minuti`.
- Reset completo su login valido. Se la finestra precedente scade, il conteggio riparte da `1`.
- Contratto risposta:
  - `401 AUTH_INVALID_CREDENTIALS` finché il lockout non è attivo
  - `423 AUTH_LOCKED` quando il lockout è attivo, con header `Retry-After`
- Il bearer token `/api/v1` già bootstrapato non introduce una policy separata: il controllo avviene sul PIN condiviso prima dell'emissione della sessione web o dell'unlock native.

<a id="integrita-del-processo-per-lacquisizione-auth-web-h1a"></a>

### Integrità del processo di autenticazione web H1a

L’acquisizione privata H1a descritta in
[ADR 0105](./docs/adr/0105-web-auth-process-integrity-assumption.md) presuppone un
processo server fidato: né gli input della richiesta né gli adapter possono
modificare i prototype globali o alterare a runtime il codice dello stesso
processo. Se una contaminazione è già presente all’ingresso, o compare durante
una chiamata sincrona osservata, l’acquisizione deve essere negata senza
pubblicare la sessione né il titolare della proiezione, il projection owner.

Resta un rischio per la disponibilità. Una mutazione persistente e concorrente
di `Object.prototype.then`, durante la risoluzione della Promise nativa di
`cookies()`, può impedire l’acquisizione. Non deve però produrre un contesto
autenticato, un’autorità recuperabile o lavoro successivo al diniego. Il rischio
va riprovato sul tree integrato H1b e nell’audit di sicurezza dell’esatto
candidato di release.

L’assunzione non copre un host compromesso, dipendenze malevole o plugin non
fidati eseguiti nello stesso processo. Non dimostra né l’intera catena di
autenticazione né la sicurezza generale del prodotto.

---

## 🧱 Proxy verso servizi locali (sicurezza SSRF)

Alcuni endpoint inoltrano richieste a servizi locali, per esempio Ollama. Per
evitare l’accesso a destinazioni arbitrarie, prevedo tre regole minime che il proxy deve rispettare:

- Permetti solo target **localhost / 127.0.0.1**.
- Permetti solo le porte previste.
- Tratta ogni risposta come input non fidato.

## 🤖 Fabric locale e import clinico guidato

MediFlow deve poter essere usato anche senza AI. Ho affidato alla Fabric l’organizzazione
delle funzioni intelligenti facoltative e dei relativi controlli. La responsabilità
di modificare la cartella non passa al modello. I percorsi della 0.8.5 ancora
attivi sono Patient Insight, Smart Import e Document Synthesis. Quando
leggono note del paziente, diario clinico o documenti analizzati, devono
rispettare anche queste regole:

- usare solo provider risolti dal punto di composizione di produzione sotto il controllo dell’host, il production root. I provider remoti richiedono un ciclo di vita attivo e una scelta esplicita
- trattare l'output del modello come **non fidato** finché un operatore non lo conferma
- non eseguire import silenziosi da testo libero verso diagnosi o terapie
- mantenere review esplicita prima di scrivere nuovi dati strutturati in scheda
- trattare `summarySnapshot` e `parseEvidenceArtifactSnapshot` degli allegati
  come artifact clinici locali, non come payload innocui di debug
- rendere visibili ricevuta di esecuzione, provenienza e validità rispetto alle fonti correnti, senza esporre prompt, output grezzo, credenziali o testo clinico
- rifiutare provider, modello, endpoint, venue, prompt, fallback o apply forniti
  dal caller

Lo stesso vale per la visita depositata da un client agente: nota,
trascrizione, PDF e proposte entrano in cartella solo con il gesto del medico,
perché MediFlow non ha una prova di provenienza indipendente dall'agente
([ADR 0195](docs/adr/0195-materiale-dell-agente-dopo-il-gesto-del-medico.md)).

Anche quando un documento riporti un codice ICD esplicito, la diagnosi estratta
resta una proposta da rivedere. Per questo il payload automatico della sintesi
non include `patients.diagnoses` (vedi ADR 0084).

Quando è configurato, Ollama serve Patient Insight, Smart Import e Document
Synthesis. Gli adapter OpenAI e Anthropic restano `default OFF` e non
intervengono come ripiego automatico. Il runner ATHENA e il suo launcher MLX
sono stati rimossi e un valore residuo di `MEDIFLOW_ATHENA_MLX_GENERATE_BIN`
viene ignorato. Treatment Reasoning resta non disponibile su ogni superficie:
`lib/ai-function-availability.ts` rifiuta le nuove richieste, mentre le
proposte già salvate restano consultabili
([ADR 0180](docs/adr/0180-athena-fuori-dal-nucleo-modelli-per-dominio.md)).

### Processi documentali

AnyDoc elabora gli allegati in un processo figlio con limiti di esecuzione.
I worker di estrazione e PDF bloccano le API JavaScript di rete. Il modello
dei permessi Node limita le operazioni Node, mentre i renderer e i parser
nativi operano fuori da quei controlli JavaScript.

Nel runtime Web condiviso con Headless, la protezione di rete del figlio
dipende dal profilo.

| Profilo | Controlli di sistema del launcher documentale |
| --- | --- |
| macOS Apple Silicon | `sandbox-exec` applica la policy Seatbelt che nega `network*`, scritture su file e fork ai worker AnyDoc/PDF. Il launcher non ripiega su Node diretto. Il processo Apple Vision ha una policy Seatbelt separata che nega `network*`. |
| Omarchy ARM | `prlimit` impone il limite dati. `unshare` avvia il figlio in un namespace di rete distinto, senza interfacce e rotte IP del guest. Il kernel deve consentire la creazione di namespace all'utente ordinario. Se l'avvio fallisce, l'elaborazione resta indisponibile. |
| Windows 11 ARM, Node x64 emulato | Il launcher Win32 richiede un AppContainer senza capacità di rete e verifica il token prima di avviare Node x64. Il figlio riceve soltanto le pipe standard e una copia temporanea degli asset documentali. Se il confinamento è indisponibile, l’elaborazione si arresta. |

Il namespace Linux riguarda la rete IP e i socket Unix astratti. I socket
Unix nel filesystem restano soggetti ai permessi del processo. Sulle altre
architetture Linux il launcher impone il limite dati tramite `prlimit`.

Per i PDF supportati, il passaggio OCR riguarda soltanto le pagine `needsOcr`.
Il riconoscimento locale usa Apple Vision sul Mac e Tesseract WASM su Linux
e Windows, quando sono disponibili gli artefatti previsti. Il risultato
conserva ordine, provenienza e hash ed è pubblicato soltanto se la sorgente
è ancora corrente. Errori, formati ambigui, documenti cifrati e motori
indisponibili fermano il percorso. Queste policy appartengono ai worker del
runtime Web. Vedi [ADR 0198](docs/adr/0198-document-child-platform-boundary.md).

DeepSeek-OCR 2/CUDA, benchmark di qualifica e readiness universale hanno stato
`OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING`. Le route OCR legacy, dopo
l'autenticazione, rispondono `410`.

### Application Services e Headless

Gli adapter Fabric/Headless e le route sottili del perimetro 0.8.5 non accedono
direttamente al database: passano dai production root e dagli Application
Services controllati dall’host. È qui che si verificano validità del contesto e
autorizzazioni e si governano conflitti, transazioni e audit. Alcune route web
storiche importano ancora `dbServer`: la separazione descritta non va estesa a
esse per analogia. Anche la ricevuta Fabric ha un limite preciso: documenta
un’esecuzione, ma non concede un’autorizzazione.

Il Supervisor Node locale di produzione avvia Web standalone e MCP in processi
figli distinti, autenticati attraverso il canale IPC privato ereditato. Governa
contesto, finalità, ambito, durata dell’autorizzazione, revoca e audit. MCP
`stdio` e Mini espongono soltanto catalogo, ricerca terminologica locale,
lettura delle Open Loops del paziente selezionato, proposta di follow-up
`proposal_only` e interrogazione semantica limitata alla sola lettura.

Il pilota profilo aggiunge soltanto `patient-profile.read.v1`, con consenso
esplicito nella UI Web sul paziente selezionato e proiezione massima `profile`
o `notes`. Senza tale concessione la connessione non riceve l'operazione né
il relativo owner AIP. La porta specifica ritorna al proprietario Web corrente.
Non basta il mirror del Supervisor. La vista contiene soltanto i quindici
campi di dominio enumerati in ADR 0146, oppure le sole note, senza identificativi
di riga, ambulatori, blob AI/documentali, SQL o percorsi. I riferimenti opachi
non concedono autorità: richiedono ancora sessione, selezione, ruolo, scope,
revisione e durata correnti. Il riuso è ammesso nella lease. Replay dopo revoca
o in altri contesti e RequestId RPC duplicati sono negati. Il budget comune
del JSON UTF-8 è 32 KiB: il superamento restituisce `output_too_large`, senza
dati parziali o troncamenti. La query non muta dati clinici o audit. Il wrapper
AIP conserva il proprio audit obbligatorio. Mini può usarla senza MCP o provider.
Verso MCP `stdio` il profilo esce pseudonimizzato: identità come segnaposto con
ruolo e testi liberi passati dal rimescolatore, nel proprietario Web prima
dell'IPC ([ADR 0194](docs/adr/0194-profilo-pseudonimizzato-per-la-chat-esterna.md)).
Mini riceve i dati veri.
Il planner semantico e le capability intelligenti non si ampliano.

Gli agenti usano dunque comandi MediFlow mediati: nessun adapter importa il
database, accetta autorità dal chiamante o apre un proprio listener. Il
candidato non autorizza sessioni agentiche generali e non dichiara installer,
onboarding o compatibilità con host MCP esterni.

F10 espone via MCP soltanto l’anteprima `pending -> completed|cancelled`. Prima
di confermare la scrittura, la UI web fidata rilegge la risorsa e richiede ruolo
medico attivo, verifica aggiuntiva dell’identità e gesto riferito a quella
specifica operazione. Il commit mantiene CAS, idempotenza, audit e ricevuta
atomici. Né la prova autorizzativa né il commit attraversano MCP. Replay,
revoca, logout o cambio di selezione negano l’operazione.

Il planner semantico, collegato al Supervisor, resta in sola lettura. Può
eseguire al massimo due operazioni scelte da un insieme chiuso e autorizzato:
ricerca terminologica e Open Loops del paziente in contesto. Non produce SQL
libero, non importa il database e non supera finalità, ambito, budget o validità
del contesto stabiliti dall’host.

Su macOS 26 o successivo, la registrazione usa API Apple sul dispositivo, con
consenso e permessi espliciti. L’audio resta entro limiti definiti e soltanto in
RAM. La trascrizione entra nella bozza solo dopo la revisione. Non esiste una
scrittura clinica automatica. Le verifiche con microfono reale e la validazione
clinica restano fuori da quanto attestato dal candidato.

Questa distinzione chiarisce anche i due modelli architetturali. In
provider-in-MediFlow, la Fabric governa un provider al servizio di una funzione
applicativa. In MediFlow-in-intelligent-host, MCP/Mini raggiungono gli
Application Services governati attraverso RPC AIP ereditato. Il secondo modello
resta candidato e non autorizza installer, onboarding, sessioni agentiche
generali, listener o accesso diretto a SQLite.

### Modello provider F7

La scelta di un provider non gli assegna di per sé un modello, una
credenziale e il permesso di svolgere ogni funzione. Il modello provider v2
separa tipo di provider, istanza, autenticazione, modello, capacità,
gruppi, associazioni e insieme delle funzioni ammesse. Anche le classi di
credenziale restano distinte: `local_model`, `api_key`, `provider_oauth`
ufficiale e `host_subscription`. Nessuna implica le altre.

Un login consumer o un abbonamento non è, da solo, una credenziale di inferenza.
Un flusso `provider_oauth` deve essere ufficiale, documentato dal provider e
separato dalle sessioni consumer: token estratti, OAuth privati e protocolli
ricostruiti non sono ammessi.

Sono integrati gli adapter HTTPS ufficiali e la prova amministrativa Document
Synthesis, il cui risultato resta da rivedere. La route è riservata agli admin,
richiede l’intento esatto `run_synthetic_nonclinical_probe` e resta
`default OFF`. Ogni uso richiede un riferimento al segreto, un ciclo di vita
attivo e regole di uscita e conservazione dei dati governate dall’host. I test
simulano il trasporto: il candidato non prova credenziali né connessioni reali.

<a id="readiness-dei-provider-locali"></a>

### Disponibilità e verifica dei provider locali

[ADR 0092](./docs/adr/0092-limite-digest-bound-readiness-ai-locale.md) definisce
l'annotazione `available_unqualified` per i percorsi Ollama correnti.

L’annotazione descrive ciò che si sa sulla disponibilità e sulle relative
prove. Non è uno stato operativo e non sostituisce `runtime`. Il fatto che un
modello sia locale, abbia un nome o presenti un determinato digest non dimostra
che sappia svolgere una funzione. Il confronto del digest prima e dopo
l’inferenza rileva alcune variazioni, ma non impedisce una sostituzione ABA,
con ritorno al modello iniziale durante l’esecuzione.

Né una ricevuta né una dichiarazione di tipo autorizzano un componente
consumatore. La qualificazione della disponibilità resta bloccata.

`clinical_application` e `engineering_operator` non condividono grant.

Nello stato documentato, iPhone e iPad usano l’host abbinato e non invocano
direttamente i provider. Un ADR successivo potrà definire capacità Apple sul
dispositivo: la descrizione attuale non le vieta.

Allo stesso modo, un endpoint loopback non dimostra `egress=none`. Un futuro
controllo di esecuzione esclusivamente locale deve verificare modello locale,
cloud disabilitato, strumenti, rete e processo. Le nuove API manterranno timeout
e annullamento interni, non accetteranno `AbortSignal` dal chiamante e
scarteranno i completamenti tardivi.

ADR 0092 non definisce il contratto Intelligence Fabric. ADR 0094 governa le
capability 0.8.5, le venue, i production root e l'assenza di authority caller.

> [!IMPORTANT]
> I tre flussi AI clinici (patient-insight, smart-import e
> document-synthesis) restano subordinati ai controlli
> di sicurezza, all’interruttore di arresto e alla governance dei modelli per
> le decisioni documentali. Nei percorsi AI locali la revisione viene prima
> dell’uso: nessuna scrittura clinica autonoma.

## ⚠️ Provider remoti con opt-in obbligatorio

Gli adapter ufficiali OpenAI e Anthropic dispongono di una prova amministrativa
con revisione del risultato. Per usarla servono sessione admin e intento
esatto. Provider e uscita dei dati restano OFF se l’host non abbia autorizzato
esplicitamente entrambi. Quando è disabilitata, la factory non legge le
credenziali. Il trasporto simulato dei test non prova connessioni reali,
account, politiche di conservazione o idoneità al trattamento di dati clinici:
il comportamento predefinito resta `local-first`.

Regole minime:

- resta OFF senza opt-in provider ed egress espliciti
- usa soltanto la data class ammessa dalla policy host-owned
- non riceve authority clinica e non può generare apply automatici
- non espone segreti, prompt, output clinico o raw response in receipt e log
- non autorizza claim di zero retention senza prova dell'account

### Voce locale, chat desktop ed uscita del testo clinico

La voce passa dal servizio locale `mediflow-voice` (`native/local-voice/`,
[ADR 0204](docs/adr/0204-servizio-locale-della-voce.md)). Il servizio ascolta
solo sul loopback e non usa librerie di rete. Il microfono lo apre la pagina
Web, che invia i blocchi audio al servizio. La trascrizione avviene sul Mac e
il medico la rivede prima di portarla nella nota o di prepararla per la chat.
Una rotta di rete accetta anche il dettato finito di un iPhone abbinato, con la
sessione dell’operatore: il Mac restituisce il testo e non conserva né audio né
trascrizione ([ADR 0218](docs/adr/0218-trascrizione-del-dettato-sul-mac.md)).

Nelle app ChatGPT e Claude i dati di MediFlow arrivano attraverso il pacchetto
della chat desktop ([ADR 0209](docs/adr/0209-chat-desktop-e-proiezione-clinica.md)):
un file `.mcpb` per Claude Desktop e un plugin locale per Codex in ChatGPT.
L’anteprima mostra il destinatario e i fatti clinici tipizzati scelti dal
medico. Dopo la conferma la porta consegna una sola volta gli stessi byte. Se
il testo o la data cambiano, la scelta decade. Codice fiscale, nomi, audio,
trascrizione originale ed identificativi interni restano in MediFlow. Una
combinazione rara di fatti clinici può comunque rendere riconoscibile una
persona. Quanto il medico scrive o detta direttamente nell’app della chat
raggiunge il fornitore prima di MediFlow e resta soggetto alla conservazione
dell’host. L’ADR 0209 è ancora in attesa di deliberazione: prima dell’uso
clinico servono la decisione sul confine dei dati ed il collaudo nelle app.

Oggi il testo clinico narrativo non esce verso provider remoti. Ogni altro
canale ha una guardia propria:

- ChatGPT ordinario richiede permesso, consenso ed evidenza valida
  dell’oscuramento. Senza questa evidenza l’invio viene negato
  (`lib/chatgpt-execution/ordinary-egress-chokepoint.ts`).
- In Impostazioni, OpenAI e Anthropic sono spenti a ogni avvio. Accettano solo tre
  documenti sintetici, con conferma per ogni invio, finché il modello non ha una misura
  clinica ([ADR 0213](docs/adr/0213-lettura-sintesi-e-contesto-dei-documenti.md)).
- La prova amministrativa `app/api/system/cloud-provider-probe` è separata: si
  abilita dall'ambiente dell'host, chiede un intento per ogni chiamata e invia
  solo un testo fisso non clinico.
- Gli agenti collegati operano entro il mandato del medico
  ([ADR 0190](docs/adr/0190-mandato-agenti-e-cassetta-della-visita.md)).

`lib/ai-egress-gate.ts` riconosce nomi, date di nascita ed identificativi e non
autorizza invii. `isEgressGateOpen()` resta `false` finché non esiste una corsia
di oscuramento promossa
([ADR 0077](docs/adr/0077-ai-provider-abstraction-and-egress-anonymization-boundary.md)).
Per questo il ciclo di vita dei provider rifiuta le credenziali diverse da
`local_model` e l’abilitazione dei provider solo cloud si ferma.

Gli adapter di Anthropic e di OpenAI passano tutti dall’esecutore comune
`lib/ai-providers/v2/official-api-execution.ts`. Prima di chiedere il segreto
del provider, l’esecutore cerca nel testo in uscita gli identificativi
riconosciuti da `egressIdentifierSpans()` e, se ne trova, si ferma con
`identifiers_in_clear`. La stessa ricerca vale per la prova con i provider
esterni (`lib/ai-provider-egress/provider-egress.ts`), che controlla anche gli
identificativi noti del paziente prima dell’invio.

---

<a id="-logging-e-redazione"></a>

## 🔒 Log e oscuramento dei dati identificativi

Uso i log per capire cosa è accaduto, non per ricostruire il contenuto clinico.
I dati sanitari non devono trapelare attraverso di essi. Oscura gli identificativi
secondo il contesto d’uso.

Il catalogo di riferimento per gli eventi di audit è definito in
[docs/adr/0015-audit-taxonomy-minimum-catalog.md](./docs/adr/0015-audit-taxonomy-minimum-catalog.md).

<a id="audit-record-vs-log-applicativi"></a>

### Distinzione tra audit e log applicativi

Le registrazioni di audit sono strutturate, versionate e ammettono soltanto
aggiunte, senza riscritture. I log applicativi devono contenere meno
informazioni e limitarsi ai dati tecnici con identificativi oscurati. Un log
testuale libero non deve sostituire il catalogo di audit.

<a id="non-loggare"></a>

### Dati da non registrare nei log
- campi paziente decifrati
- testo estratto dai documenti o contenuto OCR storico
- testo note/diario usato nei prompt AI
- suggerimenti clinici grezzi prima della conferma utente
- allegati caricati (base64)
- `summarySnapshot` o `parseEvidenceArtifactSnapshot` grezzi
- token, PIN, chiavi o salt
- prompt AI completi, risposte AI grezze e descrizioni cliniche prive di oscuramento degli identificativi

<a id="puoi-loggare-preferibile"></a>

### Dati preferibili per i log
- conteggi (es. numero record)
- timing (latenza)
- status code / classi di errore
- identificatori oscurati (es. primi 6 caratteri di un id)
- numeri di versione e flag booleane
- nomi di superfici tecniche (`web`, `native`, `api`, `job`)

### Audit v1

Quando implementi o estendi il writer audit:

- usa il catalogo `audit.v1` dell'ADR 0015
- consenti solo `eventType`, `outcome`, `actorRef`, `subjectRef` con identificativi oscurati, `sourceSurface`, timestamp e metadati strutturati
- mantieni fuori dal catalogo qualsiasi testo libero, payload clinico o
  informazione necessaria solo al rendering UI
- se un valore può identificare un paziente al di fuori del database locale, oscuralo o calcolane l’hash prima di registrarlo nei log o esportarlo

Ogni nuovo log va scritto assumendo che possa finire in un crash report:
deve contenere il minimo necessario per capire il problema e intervenire.

---

## 🔑 Gestione segreti

Non committare `.env` con valori reali. Se introduci variabili d’ambiente,
documentale nei file pertinenti (`docs/native-setup.md` o README/CONTRIBUTING)
ed evita di richiedere segreti per l’uso locale predefinito.

---

<a id="-dependency-e-security-checks"></a>

## 🧪 Controlli sulle dipendenze e sulla sicurezza

Prima di una release o di un merge rilevante, consiglio questi controlli:

```bash
npm run lint
npm run build
npm audit
npm run check:never-regress
npx tsc --noEmit
```

Opzionali (se usati nella toolchain):
- secret scanning (es. gitleaks)
- SAST / dependency auditing in CI

---

## ⚠️ Segnalazione vulnerabilità

Se ritieni di aver trovato una vulnerabilità, preferisci un canale riservato,
come GitHub Security Advisories / Security tab, quando disponibile. Se non lo
è, apri una issue **senza dettagli sensibili**: descrivi impatto e area
coinvolta, fornisci i passi minimi per riprodurre il problema e non includere
dati reali, token o payload decifrati.

La segnalazione deve sempre indicare versione o commit interessato, scenario
d’attacco e differenza tra comportamento atteso e osservato.

I rapporti pubblici sanitizzati già coordinati sono elencati in
[docs/security-audits/](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/security-audits/README.md). L’archivio non deve
contenere materiale di riproduzione sensibile né anticipare la pubblicazione di
una correzione non ancora distribuita.

### Profilo plugin con sola navigazione

Il candidato `plugin_local_ui` (ADR 0159, WUL-757) compone soltanto navigazione
finita sul Web privato. Non compone owner/lease, servizi o porte cliniche.
I nomi tool nascosti e le RPC dirette rimangono negati. Il modello riceve soltanto
`continue_in_mediflow`, indipendente dal paziente. Dati e conferme restano
nella UI locale. Readiness tecnica non è autorità clinica. Altri tool
dell'host restano fuori dal confine. Il plugin non promette isolamento OS.
