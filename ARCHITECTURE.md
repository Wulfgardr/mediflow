# Architettura di MediFlow

Il browser chiede al server locale di leggere o modificare la cartella. Il server controlla la sessione ed i permessi, chiama il servizio dell'operazione e conserva i dati nell'archivio della postazione. Per le operazioni cliniche che richiedono audit, la traccia fa parte della scrittura.

Il gestionale funziona anche senza modelli. I servizi AI producono materiale da rivedere. L'accesso alla cartella e l'autorizzazione a modificarla appartengono al runtime clinico.

Per trovare un file usa la [mappa del codice](./docs/repository-topology.md). Le decisioni stanno negli [ADR](./docs/adr/README.md). La [politica di sicurezza](./SECURITY.md) spiega che cosa protegge il sistema e quali condizioni richiede.

## 🎯 Obiettivi

Parto dal funzionamento **local-first / offline-first**, senza promettere
sincronizzazione o continuità offline universali. Un’uscita verso servizi esterni,
per telemetria, sincronizzazione o chiamate AI, richiede implementazione e
documentazione esplicite.

I campi clinici sensibili devono essere cifrati lato client con AES-256-GCM
prima della persistenza. Questa protezione per campo non copre integralmente
il file SQLite, gli identificativi, alcuni metadati e tutti i backup con un
perimetro whole-database verificato. La manutenibilità richiede codice chiaro,
contratti espliciti e modifiche circoscritte, che si possano riesaminare.

## ⚠️ Non-obiettivi (per ora)

Non rientrano nel disegno corrente una sincronizzazione completa via internet,
un server multi-tenant o telemetria e analytics eseguiti in background.

---

## 🧱 Panoramica del sistema

MediFlow è un sistema locale ibrido: l’app Next.js fornisce interfaccia web,
route API, stato operativo del nodo e accesso al database SQLite. Il contratto
versionato `/api/v1/*` permette ai client di usare servizi espliciti senza
dipendere dai dettagli della UI. La sua parte `network`, accessibile dopo
pairing, comprende lettura dei pazienti e scritture versionate di
profilo/status, diario clinico, terapie, checkup e osservazioni.

La cartella non dipende dai modelli. Quando sono configurati, Ollama può servire
Patient Insight, Smart Import e Document Synthesis. Treatment Reasoning resta nel catalogo come funzione indisponibile, secondo l’[ADR 0180](./docs/adr/0180-athena-fuori-dal-nucleo-modelli-per-dominio.md). Gli allegati iniziano invece da AnyDoc,
un passaggio deterministico locale: Apple Vision prosegue soltanto sulle
pagine PDF supportate `needsOcr`. Il servizio ICD-11 WHO è un Application
Service accessibile solo dal server, con sidecar locale opzionale nel percorso
0.8.6. OpenMed è un sidecar locale per oscuramento dei dati identificativi (redaction) in shadow/benchmark, non
esposto ai client.

Il Web, aperto dal launcher locale, è la superficie standard per Mac, Windows e Linux. Il client Rust/GPUI ed il target Swift per Mac sono ritirati (ADR 0200 ed ADR 0207). I client iPhone e iPad condividono `MediFlowAppleShared` ed accedono all'host attraverso il contratto `home-base + /api/v1`. Solo l'host apre il database. L'[ADR 0200](./docs/adr/0200-web-standard-launcher-e-ritiro-app-desktop.md) registra la scelta.

Il default resta **local-only sul singolo computer**. Attivando esplicitamente
`network-home-base`, l’operatore può esporre `/api/v1/network/*` sulla LAN a
client fidati e associati. Il perimetro parte dalla lettura e ammette soltanto
le scritture documentate: ciclo di vita e profilo paziente, moduli clinici
non-AI, prestazioni, protesica e creazione documentale manuale. Cache,
esportazioni e backup seguono i propri percorsi espliciti.

Per `SISS` e `FSE` il confine rimane il passaggio contestuale verso i servizi
ufficiali e i percorsi `webapp-assisted`, finché non esista un canale
`SSI/A2A` qualificato, documentato e sostenibile.

Il diario locale `/api/siss-handoffs` restituisce la versione host della voce
(1 alla creazione). Aggiornamento e cancellazione richiedono il `patientId`
e la `version` osservati: un paziente diverso restituisce 404, una versione
superata 409, senza mutazione né audit di successo. Confronto, incremento
all'aggiornamento e audit obbligatorio condividono la transazione IMMEDIATE.
La UI conserva questi valori dalla voce visualizzata, prima della conferma,
e rilegge tramite la live query dopo il successo. Non cambia la superficie
`/api/v1` né introduce collegamenti regionali.

### Registrazione della visita Web

`POST /api/patients/[id]/visit-commit` salva la nota, le voci confermate e un evento di audit nella stessa transazione SQLite. Richiede una sessione operatore Web locale, la generazione corrente dell’archivio e un paziente attivo nell’ambulatorio selezionato. La ricevuta contiene l’ID della nota, gli ID delle singole voci con il relativo `sourceEntryId`, la nuova versione della scheda e l’ID dell’audit.

Il client sbloccato prepara il comando con `db.prepareVisitCommit`. Legge la versione osservata della scheda, aggiunge diagnosi ed esenzioni ai dati precedenti e cifra i campi protetti con la chiave della sessione. L’host verifica le selezioni sui cataloghi locali e la completezza delle risposte alle scale. La corrispondenza tra i valori confermati e il contenuto cifrato dipende dal client Web che possiede la chiave.

Per ripetere una richiesta dopo una perdita di connessione, il client conserva il comando già cifrato e il suo UUID `entryAttempt`. Il reinvio restituisce la stessa ricevuta con HTTP 200. Un contenuto diverso con lo stesso UUID o una versione superata restituiscono 409. Un paziente assente, archiviato, nel cestino o fuori ambulatorio restituisce 404 anche al reinvio.

### Porte locali (default)

| Componente | Default | Note |
| --- | --- | --- |
| Next.js (UI + API) | `http://127.0.0.1:3000` | Solo locale. |
| TLS proxy (trasporto native) | `https://127.0.0.1:3443` | Inoltra verso :3000. |
| Ollama (AI generativa generale) | `http://127.0.0.1:11434` | Opzionale, non esegue OCR nel percorso allegati 0.8.5. |
| AnyDoc e OCR selettivo | processi figli locali con limiti | AnyDoc esegue il primo passaggio. Il riconoscimento delle sole pagine PDF `needsOcr` usa Apple Vision su Mac o Tesseract WASM sui profili previsti. Le protezioni del figlio dipendono dal [profilo di sistema](./SECURITY.md#processi-documentali). |
| ICD-11 WHO | Loopback fisso, solo dal server | Sidecar locale opt-in. Il provisioning manuale non è attestato da questa architettura. |
| OpenMed redaction (shadow) | `http://127.0.0.1:18080` | Opzionale, non accessibile dai client. |

---

## 🔒 Confini di fiducia e modello di sicurezza

### Dati a riposo

Il dato autorevole vive in un singolo file SQLite, `medical.db`. Browser e
client nativi cifrano i campi sensibili prima della scrittura su disco; lo
stesso vale per gli artifact documentali `attachments.summarySnapshot` e
`attachments.parseEvidenceArtifactSnapshot`, che sono dati clinici e non
semplici metadati tecnici.

Il PIN non viene persistito, ma il file SQLite non è cifrato integralmente:
non se ne può dedurre una proprietà zero-knowledge dell’intero database.
Gli scrittori esistenti salvano i valori protetti in questo formato:

```
ENC:<iv_b64>:<cipher_b64>
```

Il solo `attachments.data` della creazione del paziente da documento usa `ENC2:<wrap_iv_b64>:<wrapped_key_b64>:<iv_b64>:<cipher_b64>`, cifrato dal client con chiave casuale per file avvolta dalla master key e AAD dell’appendice di [ADR 0042](./docs/adr/0042-document-driven-new-patient-review-and-prudent-therapy-persistence.md); nome, percorso e altri campi mantengono `ENC:<iv_b64>:<cipher_b64>`, senza migrare gli allegati preesistenti.

Lo swap di manutenzione conserva una snapshot SQLite autonoma dell'originale
in `medical.db.swap-recovery` prima di rinominare il database. La snapshot
include le pagine WAL tramite l'API di backup SQLite. Un journal locale lega
target e digest delle due snapshot. Dopo la riapertura e i controlli schema,
il runtime sincronizza database/WAL e registra un commit persistente prima di
restituire il controllo all'applicazione. Da quel punto un errore di pulizia
non autorizza il ritorno all'originale: le scritture successive restano valide.

All'avvio, l'assenza di residui produce `CLEAN`. Un journal valido di un owner
terminato consente `RECOVERED`, scegliendo l'originale prima del commit o il
database corrente dopo il commit. Journal incompleti, target discordi, link,
collisioni e residui legacy `.old-*`/`.repair-tmp*` senza provenienza verificata
producono `HOLD` prima dell'apertura, della copia legacy e del bootstrap.
L'operatore deve conservare l'intera directory, fermare gli accessi concorrenti
e far verificare l'identità dell'archivio da recuperare. Rinominare o cancellare
residui solo per superare il blocco non è una procedura di recupero. Le build
Next.js non ispezionano né recuperano l'archivio persistente.

Questo protocollo riguarda lo swap locale e non è un backup completo della
directory dati: export v1, custodia delle chiavi e ripristino dell'autorità
restano contratti distinti. Il protocollo di ammissione descritto in
[ADR 0142](docs/adr/0142-sqlite-maintenance-admission.md) registra lo scheduler
prima dell'apertura SQLite e conserva il lease fino alla chiusura nativa.
Un intent impedisce nuovi partecipanti e attende quelli già ammessi prima di
eseguire la callback di manutenzione. Non prova il drain di operazioni Web
asincrone o di tool non ancora integrati: il collegamento al repair online e al
recovery di startup resta una tranche successiva, con requisito operativo HOLD.
Non si cancellano marker in base a mtime o PID. Errori di sincronizzazione o file
bloccati non vengono ignorati. Le prove con terminazione di processo e guasti
iniettati non qualificano perdita di alimentazione, filesystem o installazioni
Windows/Linux, e non attestano RPO zero.


### Confini di autenticazione

Le superfici API hanno tre ruoli distinti. La **Web API** (`/api/*`) serve il
browser e richiede una sessione server. La **Native API** (`/api/v1/*`) serve i
client nativi, deve restare versionata e stabile e richiede un token locale,
trasportato su HTTPS locale tramite TLS proxy.

Quando il medico torna alla lista, il browser rilegge pazienti, controlli e diario
dal server. Per queste tre liste Web può inviare l’`ETag` dell’ultima risposta.
Il server verifica la sessione e confronta ambulatorio, generazione dell’archivio,
revisione dell’applicazione, modifiche SQLite e contenuto della lista. Con un
`304` il browser riapre il JSON conservato in memoria prima della decifratura.
Il blocco della sessione o il cambio di ambito scarta le copie. I client che
omettono `If-None-Match` ricevono il JSON completo.

La **Network API** (`/api/v1/network/*`) esiste operativamente soltanto in
modalità `network-home-base` e richiede sia il pairing esplicito del dispositivo
sia una sessione operatore valida. La lettura resta il punto di partenza.
Le scritture versionate sono limitate a creazione, cestino e ripristino del
paziente, profilo/status, diario, terapie, checkup, osservazioni, prestazioni
e protesica.

Il nodo resta privo delle chiavi cliniche. Il client genera un Bundle FHIR R4
`collection` attraverso la mappatura export-only v0, che non attesta la conformità
completa ai profili o l’ingestione da parte di terzi. Completano il perimetro
il pre-check FSE locale, la guardia di revisione e la discovery di capability,
identità e nodo in doppia autenticazione. Farmaci, esenzioni, terminologia e
prestazioni sono cataloghi in sola lettura.

Per i documenti sono ammessi lettura, creazione manuale cifrata, riferimenti
sigillati agli allegati e calcoli deterministici senza persistenza. Restano
esclusi PUT/DELETE paired degli allegati, artifact derivati dai documenti,
invocazione AI, cancellazione fisica remota, sincronizzazione e scritture
offline (ADR 0076). Spegnere la modalità di rete non revoca i pairing:
i token diventano inerti e il data plane risponde `403 NETWORK_MODE_DISABLED`
finché la modalità non viene riattivata.

I client nativi usano questi contratti. Non devono dipendere da scraping HTML
o dettagli interni di React/Next, né prendere scorciatoie verso la UI o il database.

### Proxy verso servizi locali

La risposta di un servizio non diventa fidata perché passa da un proxy. Ogni
endpoint deve ammettere soltanto destinazioni localhost in allowlist, impedire
SSRF e target remoti e trattare ogni risposta come input non fidato.

### Application Services, Fabric e Headless 0.8.5

Le regole di dominio devono avere un responsabile riconoscibile. Nel perimetro
Fabric/Headless 0.8.5 sono i punti di composizione di produzione, o
*production root*, e gli Application Services dell’host a possedere controlli
sulla validità del contesto, conflitti, transazioni e accesso a SQLite. Route
sottili e adapter headless non duplicano queste regole e non aprono il database.
Alcune route Web storiche importano ancora `dbServer`: restano fuori da questa
affermazione generale e non ne costituiscono una prova.

Ho previsto la Fabric per usare le funzioni intelligenti solo dove servono. Nel sorgente locale 0.8.5 i quattro percorsi end-to-end sono
Patient Insight, Smart Import, Document Synthesis e Treatment Reasoning.
La tabella conserva il perimetro di quella fase, non lo stato della successiva
pubblicazione 0.8.6.

| Stato | Perimetro 0.8.5 |
| --- | --- |
| `INCLUDED` | Quattro percorsi Fabric con sole proposte, AnyDoc e Apple Vision locale sulle pagine PDF `needsOcr`, selettore guidato e associazione atomica, provider v2 e prova amministrativa `default OFF`, Supervisor locale con figli Web e MCP, planner in sola lettura collegato, F10 end-to-end, registrazione Apple sul dispositivo, con revisione. |
| `VERIFIED_LOCAL` | Evidenze mirate nel tree per contratti, production root e crosswalk. La suite integrata finale resta una prova separata. |
| `NOT_READY` | Credenziali o rete cloud live, installer, onboarding e compatibilità con host MCP esterni, microfono reale e validazione clinica della registrazione, prova terminale sul tree finale di quella fase. |
| `OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING` | DeepSeek-OCR 2/CUDA, benchmark di qualifica e disponibilità OCR universale. |

Il chiamante entra da una route autenticata e riceve una proposta con ricevuta,
provenienza e controllo di validità del contesto. Il livello massimo resta
`proposal_only`: provider, endpoint, sede di esecuzione, prompt, fallback e
applicazione non sono scelte libere del chiamante. Per il modello, ADR0129
ammette soltanto preferenze e override opachi risolti contro il catalogo
corrente dell’host. Non trasforma il browser in un configuratore arbitrario.

Ollama serve, quando configurato, i primi tre percorsi. ATHENA su MLX serve
soltanto Treatment Reasoning. I loro cicli di vita sono separati e non si trasferiscono
stato, autorizzazioni o fallback. OpenAI e Anthropic restano `default OFF` e
non sono destinazioni alternative implicite.

ATHENA è inclusa soltanto quando l’host configura sia l’artifact del modello
sia un runner locale. `MEDIFLOW_ATHENA_MLX_GENERATE_BIN` può indicare solo un
eseguibile assoluto `mlx_lm.generate`, senza argomenti o shell. Senza override,
il launcher `uvx` rimane offline e si blocca se la cache necessaria manca.
Questo percorso non attesta disponibilità universale di ATHENA o del runtime
MLX generico.

Provider v2 distingue tipo e istanza del provider, autenticazione e modello,
capability, gruppi, binding e allowlist delle funzioni. Separa inoltre le
classi di credenziale `local_model`, `api_key`, `provider_oauth` ufficiale e
`host_subscription`. OpenAI Responses e Anthropic Messages mantengono i nomi
delle rispettive API: i loro adapter HTTPS ufficiali e la prova amministrativa
Document Synthesis non sono l’integrazione consumer ChatGPT.

Quella prova è riservata agli amministratori e richiede l’intento esatto
`run_synthetic_nonclinical_probe`. Il default resta `OFF`. Ogni composizione
richiede ciclo di vita attivo, istanza dell’host, riferimento al segreto e
politiche esplicite di uscita e conservazione. I test usano trasporti simulati,
non attestano credenziali, rete live, account o retention. Login consumer e
abbonamento dell’host non costituiscono accesso API. OAuth privati o ricostruiti
restano vietati. Il canale ChatGPT successivo mantiene i controlli distinti
di ADR0134, senza una nuova qualifica live consumer sul candidato finale.

Il selettore Fabric lavora sulle cinque capability nominate. La discovery
mostra solo profili compatibili. Lo smoke usa fixture sintetiche. Il binding
si attiva in modo atomico, versionato e reversibile. Scoprire un profilo o
superare uno smoke non qualifica il runtime e non persiste segreti.

Il Supervisor Node locale è il processo padre fidato: avvia Web standalone e
MCP come figli distinti su un canale IPC privato ereditato, mantenendo contesto,
finalità, ambito, durata dei permessi (*lease*), revoca e audit. MCP `stdio` e
Mini condividono catalogo, ricerca terminologica, lettura delle Open Loops
nel paziente autorizzato, proposta follow-up `proposal_only` e interrogazione
semantica circoscritta in sola lettura. Mini nella 0.8.5 era una base CLI
senza callsite del Supervisor di produzione. WUL-696 aggiunge quel raccordo
nelle revisioni successive, senza attestare il completamento clinico generale.
Gli adapter non importano SQLite, non accettano autorità dal chiamante e non
aprono listener propri. Non si dichiarano installer, onboarding universale o
compatibilità con host MCP esterni.

F10 espone via MCP soltanto l’anteprima della transizione
`pending -> completed|cancelled`. La UI Web fidata rilegge la risorsa e richiede
ruolo medico attivo, step-up e gesto specifico per l’operazione. Il commit
mantiene CAS, idempotenza, audit e ricevuta atomici. La prova autorizzativa e
la scrittura non attraversano MCP e non sono delegate all’agente.

Restano quindi due modalità: **un provider dentro MediFlow**, scelto dalla
Fabric per una funzione applicativa, e **MediFlow dentro un host intelligente**,
che raggiunge soltanto le operazioni nominate via MCP `stdio` o Mini su AIP
RPC ereditato. Condividere il contratto non attribuisce a un agente l’autorità
dell’host né promette compatibilità con qualunque client.

Il pianificatore semantico, collegato al Supervisor, compone al massimo due
operazioni ammesse fra ricerca terminologica e Open Loops del paziente, entro
budget limitati. Non produce SQL libero, non scrive dati e non accede
direttamente a SQLite.

Su macOS 26 o successivo, la shell comprende cattura e trascrizione italiana
con API Apple sul dispositivo. Occorrono consenso esplicito e revisione prima
di trasferire il testo alla bozza. L’audio rimane limitato alla RAM. Non sono
eseguite scritture cliniche automatiche. Microfono reale e validazione clinica
restano fuori dalle prove dichiarate per quel candidato.

---

## 🗄️ Flusso dati (alto livello)

Il diagramma mostra come si collegano componenti e contratti. Non attesta la
distribuzione delle app native o l’attivazione dei servizi opzionali.

```mermaid
flowchart TB
  subgraph "Client"
    Web["Web UI (Browser)"]
    Mac["Native macOS (SwiftUI)"]
    Peer["Paired Apple client (iPhone/iPad/macOS)"]
  end

  subgraph "Transport"
    TLS["TLS Proxy :3443"]
  end

  subgraph "Backend"
    Next["Next.js :3000 (UI + API)"]
    DB[("SQLite medical.db")]
  end

  subgraph "Services"
    Ollama["Ollama :11434"]
    Athena["ATHENA / MLX<br/>Treatment Reasoning"]
    AnyDoc["AnyDoc + Apple Vision<br/>estrazione locale"]
    ICD["ICD-11 WHO<br/>server-only"]
  end

  Web -->|HTTP| Next
  Mac -->|HTTPS| TLS -->|HTTP| Next
  Peer -->|HTTPS + paired creds| TLS

  Next --> DB
  Next --> Ollama
  Next --> Athena
  Next --> AnyDoc
  Next --> ICD
```


---

## 📚 Struttura repository (mappa mentale)

La [mappa del codice](./docs/repository-topology.md#da-dove-partire) indica dove iniziare per launcher, scheda, archivio, audit, documenti e client.

## 🔌 Contratti che devono restare stabili

Il formato di cifratura e il mapping dei campi protetti lato client non si
cambiano implicitamente. Il contratto **native API** (`/api/v1/*`) deve restare
versionato, documentato e retrocompatibile nella stessa major. Il default è
`local-only`; `network-home-base` rimane opt-in, paired e centrato sulla lettura,
con scritture versionate limitate alle funzioni ammesse. Le eccezioni
documentali seguono ADR 0076.

La cancellazione ordinaria del paziente e delle sotto-risorse cliniche resta
reversibile: DELETE scrive un tombstone con controllo di versione. La
cancellazione fisica passa solo da strumenti amministrativi espliciti e
registrati in audit, secondo [ADR 0066](./docs/adr/0066-patient-soft-delete-lifecycle.md).
`patients.documentInsights` può convivere con artifact documentali più ricchi,
ma gli artifact persistiti rimangono locali e cifrati.

Nel Dossier, l’estrazione preparata può proporre un codice con
`proposedCode`, `proposedSystem: "ICD-11"` e `codeStatus: "proposto"`.
MediFlow conserva la descrizione e la citazione. Quando il documento riporta
già un codice, il medico può scegliere se usare quello scritto nella fonte,
usare o correggere il codice ICD-11, oppure accettare la diagnosi senza codice.
La revisione applica una sola diagnosi per voce e verifica nel catalogo WHO
locale il codice proposto o corretto prima della scrittura cifrata e tracciata.
L’accettazione in blocco e l’operatore lasciano queste voci alla revisione
individuale. Il deposito tramite agente continua a verificare il codice
riportato nella fonte.

Per le estrazioni preparate del Dossier Web, «Accetta il verificato e applica»
confronta con il testo conservato anche la posologia della terapia, il segno e
l’intervallo del risultato di laboratorio, la priorità e le singole voci della
prescrizione. I valori che il passaggio non conferma restano da rivedere. Il
controllo vale anche per le proposte in attesa salvate prima dell’aggiornamento.

Dopo l’import autorizzato nel Dossier, MediFlow registra automaticamente in
scheda le voci documentali verificate dei CDA2, con il passo dell’originale
conservato. Le registrazioni sono note documentali. Le righe dei promemoria di
ricetta entrano allo stesso modo solo con un profilo di lettura qualificato e
mantengono il ruolo della singola riga. La qualifica di ogni profilo pubblico è
un dato in `lib/dossier-prescription-qualification.ts`: il profilo del
promemoria non ha ancora raggiunto la soglia e le sue righe arrivano in
revisione con il motivo. I casi dubbi e le proposte da modello restano in
revisione. [ADR 0212](./docs/adr/0212-acquisizione-documentale-verificata.md)

La root web `/` apre direttamente il cockpit Kree8, unica shell ufficiale su
`main`, come stabilito da [ADR 0060](./docs/adr/0060-kree8-cockpit-live-root-entry.md).
Graphite è un riferimento storico del principio no-selector. Nuove
sperimentazioni non diventano selettori runtime persistiti senza un filone
di lavoro e una decisione espliciti. Il selettore Fabric riguarda invece il
binding delle funzioni: discovery compatibile, smoke sintetico e attivazione
atomica con rollback non cambiano la shell e non qualificano il runtime.

Il principio locale esclude dipendenze cloud predefinite. SISS/FSE resta
coordinamento contestuale verso percorsi ufficiali, senza affermazioni di
integrazione regionale nativa certificata fuori dal contratto documentato.

Nel percorso documentale 0.8.5 AnyDoc è il primo passaggio automatico locale.
Solo le pagine PDF supportate `needsOcr` raggiungono materializzazione,
rendering e Apple Vision. La ricomposizione conserva ordine e provenienza e
si blocca se la fonte non è più corrente o il motore non è disponibile.
DeepSeek-OCR 2/CUDA conserva lo stato
`OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING`. Le route OCR legacy rispondono `410`
dopo l’autenticazione.

Le preferenze Fabric seguono [ADR 0129](./docs/adr/0129-function-model-catalog-preferences.md):
default durevole e override di richiesta provengono da un catalogo sigillato
dell’host. Il servizio nominato non ammette provider e non ripara implicitamente
binding non validi. I quattro percorsi generativi restano `proposal_only`:
ricevuta e provenienza non autorizzano l’applicazione.

Nell’accesso headless nessun adapter apre SQLite. MCP/Mini raggiungono soltanto
Application Services nominati via AIP RPC ereditato dal Supervisor locale.
Installer, onboarding e compatibilità con host MCP esterni richiedono evidenze
separate, non si deducono da questo contratto.

---

## 🧭 Come si cambiano le scelte architetturali

Per ogni modifica non banale, scrivi un ADR in `docs/adr/`, breve e concreto:
problema, opzioni, compromessi, decisione e primo intervento circoscritto.
Aggiorna [ARCHITECTURE.md](./ARCHITECTURE.md) solo quando cambino la visione
stabile o i confini. Aggiorna il [walkthrough](https://github.com/Wulfgardr/mediflow/blob/0652419dac144340a9340ee0d75ce89130941cec/docs/walkthrough.md) quando cambi il
flusso reale end-to-end. Aggiorna la [topologia dei dati](https://github.com/Wulfgardr/mediflow/blob/0652419dac144340a9340ee0d75ce89130941cec/docs/topologia-dati-flussi.md)
quando cambino percorsi, confini di fiducia o superfici API.

Se cambia chi governa un tema o dove trovarne il contratto, riallinea
[docs/README.md](./docs/README.md) e [docs/markdown-index.md](./docs/markdown-index.md).

### Plugin locale con UI separata, candidato WUL-757

[ADR 0159](docs/adr/0159-plugin-local-ui-navigation.md) aggiunge una composizione
fissa `plugin_local_ui` sopra Supervisor, MCP e canale Web privato esistenti.
Accetta solo quattro intenti di navigazione, anche prima del login. Nessun
owner, lease o servizio clinico viene composto nel parent del profilo. Il
Web conferma la propria readiness tecnica prima dell'inoltro. Notifiche senza
coda o replay raggiungono i documenti locali correnti. Le viste richiedono
conferma locale e verifica della validità del contesto. Senza un documento
connesso viene aperta una pagina locale fissa, senza argomenti clinici.

Codex locale e Claude Code hanno manifest sottili sullo stesso ingresso
sorgente ammesso e versionato. Il pacchetto non è il prototipo sintetico,
non incorpora la UI nell'host e non consegna dati paziente al modello. Le
prove del codice candidato restano distinte da installazione, qualifica degli
host e ammissione clinica.

### Profili locali per i promemoria del Dossier

Il lettore può riconoscere profili privati forniti dall’installazione. La
ricevuta mostra il digest del profilo usato in `source.readerProfileSha256`.
Lo SHA-256 copre il JSON completo del profilo convalidato, con le chiavi degli
oggetti in ordine lessicografico e l’ordine delle liste conservato.

Dopo le misure di [ADR 0212](./docs/adr/0212-acquisizione-documentale-verificata.md),
il processo Web locale può ricevere la coppia `id@sha256` in
`MEDIFLOW_DOSSIER_QUALIFIED_PRESCRIPTION_PROFILES`. Per più profili, separa le
coppie con virgole. Un profilo privato senza una coppia identica produce una
voce in revisione. Conserva profili e abilitazioni nell’installazione locale.
