# ADR: Architecture Decision Records

Una scelta architetturale continua a produrre conseguenze anche dopo che il
codice è cambiato. Gli ADR (Architecture Decision Records) ne conservano perciò
problema, alternative e ragioni, così che sia possibile comprendere i confini
di sicurezza e le scelte di manutenzione di MediFlow, sul web e sul nativo.

Le sintesi richiamate sotto descrivono la decisione e il pacchetto iniziale a
cui si riferiscono. L'approvazione di un ADR non equivale alla consegna di un
runtime, e un limite storico della prima implementazione non sostituisce una
verifica dello stato successivo.

<a id="adr-piu-recente"></a>

## Decisioni richiamate

- L’[ADR 0213](0213-lettura-sintesi-e-contesto-dei-documenti.md), **proposto** il 06/12/2026, descrive come una voce nasce da un modello che cita i passi, come lo stesso compito si esegue in locale o con un provider esterno, e come il riepilogo porta la fonte per ogni riga.
- L’[ADR 0216](0216-provenienza-clinica.md), **proposto** il 22/12/2026, distingue le fonti delle diagnosi e delle allergie.
- L’[ADR 0215](0215-conferma-delle-voci-chiare.md), **proposto** il 22/12/2026, descrive la conferma delle voci chiare e le decisioni rimaste in visita.

- L’[ADR 0212](0212-acquisizione-documentale-verificata.md), **accettato** il 06/12/2026, definisce quali voci il Dossier può acquisire automaticamente, quando coinvolgere il medico e come consultare la fonte o annullare una registrazione.

- L’[ADR 0211](0211-mappa-dei-passi-ed-estrazione-con-provenienza.md), **accettato** il 05/12/2026, lega i passi ai byte dell’originale e fissa le prove di copertura delle pagine PDF e delle sezioni CDA2.

- L’[ADR 0210](0210-snapshot-locale-cifrato-mobile-e-riconciliazione.md), **accettato** il 03/12/2026 per il filone post-0.9.1, definisce la copia locale dei pazienti su iPhone e la scelta del medico quando una bozza incontra una modifica sul Mac.

- L'[ADR 0207](0207-solo-web-con-app-mobile.md), **accettato** da Leonardo il 29/11/2026 (Refs WUL-987), esegue l'ADR 0200: il prodotto è il Web avviato dal launcher con l'app per iPhone e iPad; escono il client Rust/GPUI e l'app per Mac. Restano aperti la pulizia della libreria condivisa senza il Mac e il ruolo del launcher come «faro» per il collegamento del mobile.
- L'[ADR 0208](0208-modello-della-voce-da-launcher-e-web.md), **accettato** da Leonardo il 29/11/2026 (Refs WUL-997), porta l'installazione del modello della voce nel launcher e nel Web: comando `mediflow-voice install-model` fuori dal servizio, con profilo Seatbelt suo e proxy degli host del catalogo; il servizio resta senza rete e senza scritture.
- L'[ADR 0205](0205-documenti-dal-fascicolo.md), **accettato** da Leonardo il 26/11/2026 con tre limiti dichiarati (Refs WUL-949), porta nell'import Dossier la cartella `FSE_<codice fiscale>` scaricata dall'estensione separata di Chrome, nel modulo Lombardia, con confronto del codice fiscale prima della lettura, categoria e data dal nome, documenti già importati saltati e nessun contatto con il portale SISS.
- L'[ADR 0202](0202-da-decidere-e-decisione-voce-per-voce.md), **accettato** da Leonardo il 25/11/2026 (Refs WUL-960), unisce visite in arrivo e revisione Dossier nella pagina «Da decidere» e aggiunge la decisione voce per voce (Tieni, Correggi, Scarta) di una visita accanto all'applicazione intera, con le invarianti controllate in TLA+.
- L'[ADR 0204](0204-servizio-locale-della-voce.md), **accettato** da Leonardo il 26/11/2026 (Refs WUL-828), estrae la voce locale da GPUI in `native/local-voice`: un servizio solo sul loopback, chiuso in Seatbelt, che risponde al solo server Web con richieste firmate dal segreto del launcher e tiene audio e testo solo in memoria. Con il servizio configurato «Registra la visita» sta nella testata della scheda; la trascrizione rivista della prima visita resta in scheda come documento.
- L'[ADR 0203](0203-pacchetti-prestazioni-territoriali.md) propone il confine dei pacchetti di prestazioni per diagnosi nel modulo Lombardia (`lom`), con stati di approvazione nei tipi, fonti e catalogo regionale obbligatori e generazione pura rispetto allo storico senza scritture cliniche.
- L'[ADR 0201](0201-sedi-dal-web-comando-confermato.md), accettato il 25/11/2026 (Refs WUL-961), fa cancellare o svuotare una sede dal Web solo con il piano mostrato prima e il PIN di conferma, e toglie le rotte host che lo facevano con la sola sessione.
- L'[ADR 0200](0200-web-standard-launcher-e-ritiro-app-desktop.md), accettato il 25/11/2026 (WUL-880), fa del Web locale l'unica applicazione desktop su macOS, Windows e Linux, con un launcher piccolo per sistema e le app iPhone e iPad. GPUI e la finestra Mac Swift si ritirano in PR ordinate, dopo che la voce locale è diventata un servizio con la sua interfaccia di registrazione Web. La cassetta a finestra chiusa dell'ADR 0191 resta un modulo facoltativo del launcher del Mac, spento in partenza.
- L'[ADR 0199](0199-web-session-client-proof.md), accettato il 19/11/2026 per la 0.9.1, lega la sessione al documento Web o al client locale autenticato e richiede di aggiornare insieme server e GPUI.
- L'[ADR 0198](0198-document-child-platform-boundary.md) propone il confine documentale di Web e Headless. Il 19 novembre 2026 Leonardo ha approvato l’isolamento di rete imposto dal sistema come requisito di consegna su Windows 11 ARM. L’ADR registra le prove su macOS ARM64, Omarchy ARM e Windows 11 ARM. La ricetta resta proposta durante l’integrazione.
- L'[ADR 0195](0195-materiale-dell-agente-dopo-il-gesto-del-medico.md), accettato il 19/11/2026, fa entrare in cartella nota, trascrizione, PDF e proposte depositati da un client agente solo dopo il gesto del medico, sul Web o nella conferma nativa che li mostra per intero.
- L'[ADR 0194](0194-profilo-pseudonimizzato-per-la-chat-esterna.md), accettato il 19/11/2026, fa uscire verso la chat MCP il profilo del paziente con segnaposto al posto dell'identità, sostituiti nel proprietario Web prima dell'IPC. Mini e le corsie HTTP restano con i dati veri.
- L'[ADR 0193](0193-egress-clinico-controllato-dal-server.md), accettato il 19/11/2026, fa rifiutare dal server le operazioni cliniche dei mandati cloud senza egress dichiarato e toglie dall'applicazione automatica le cassette già depositate così.
- L'[ADR 0192](0192-segnaposto-con-ruolo-e-date-relative.md), accettato il 19/11/2026, dà un ruolo ai segnaposto verso i modelli cloud, lega i ruoli ai campi dell'output ed esprime le date cliniche come scostamenti in giorni. La data di nascita non esce mai come scostamento.

- L'[ADR 0191](0191-conferma-da-chat-e-cassetta-senza-finestra.md), accettato il 18/11/2026, definisce la conferma da Codex tramite autenticazione macOS e il servizio facoltativo della cassetta con chiave in memoria fino a 8 ore; dal 25/11/2026 il servizio è un modulo del launcher macOS, assente su Windows e Linux. Dal 22/12/2026 (WUL-973) l'esito della visita si legge dalle decisioni registrate voce per voce.

- [0190-mandato-agenti-e-cassetta-della-visita.md](./0190-mandato-agenti-e-cassetta-della-visita.md): mandato fino a 24 ore, deposito cifrato e applicazione condizionata della visita. Il runtime resta subordinato alla composizione atomica dei writer.

- [0183-autore-delle-voci-di-diario.md](./0183-autore-delle-voci-di-diario.md): autore assegnato dal server, schema 10 e contratto di lettura additivo.
- [0184-prove-sul-comportamento-e-vincoli-sul-testo.md](./0184-prove-sul-comportamento-e-vincoli-sul-testo.md): prove sul comportamento e vincoli sul testo dei sorgenti ammessi solo per confini, contratti immutabili e verifica formale.
- [0185-rotta-di-mediflow.md](./0185-rotta-di-mediflow.md): un centro (la cartella dei pazienti che il sistema non vede) e un laboratorio intelligente; giri di due settimane, quaderno delle idee in Linear, orizzonte senza numeri; dal 22 dicembre 2026 la prossima versione in otto risultati, uniti appena provati.

- [0166-athena-method-runner-boundary.md](./0166-athena-method-runner-boundary.md): **Proposed (2026-10-26)**; I-3b/WUL-790, metodo Fabric separato dal runner locale con byte conservati; ammissione delle venue remote subordinata ad ADR accettato e qualità I-7.

- [0162-local-computer-use-executor.md](./0162-local-computer-use-executor.md): **Ritirato (2026-12-09)**, proposto il 2026-10-23; filone CU, esecutore locale, confini privacy per client, autorità dell’atto e riconciliazione senza duplicati; solo documentazione, nessuna ammissione clinica.

- [0160-mediflow-in-desktop-chat.md](./0160-mediflow-in-desktop-chat.md): **Proposed (2026-10-22, secondo round)**; WUL-788, canali per host dopo R/L, Touch ID/PIN nativi, mapping di sessione, importazione, Fabric, viste, prestazioni e pubblicazione; ammissione clinica distinta.

- [0157-hl7-conformance-at-clinical-boundaries.md](./0157-hl7-conformance-at-clinical-boundaries.md): **Accepted (2026-10-21)**; WUL-784/785, conformità HL7 per scambi clinici interoperabili con corpus sintetico dei mapper reali e validatore ufficiale in CI; IPS separato, primo documento italiano CDA-PSS 1.5 e confini non HL7 dichiarati.

- [0158-territorial-packs.md](./0158-territorial-packs.md): **Accepted (2026-10-21)**; WUL-785, nucleo internazionale per le nuove installazioni, Italia e Lombardia sotto capacità host versionata, migrazione conservativa e storico leggibile con pacchetto disattivo.
- [0154-population-demographics-read-boundary.md](./0154-population-demographics-read-boundary.md): WUL-771; lettura demografica della popolazione paired, proiezione minima e calendario client esplicito nel calcolo TypeScript condiviso, senza diagnosi o autorità di audit.
- [0155-account-profile-read-and-conditional-update.md](./0155-account-profile-read-and-conditional-update.md): WUL-771; lettura del profilo dell'account e aggiornamento condizionale con versione derivata dal contenuto, archivio e sessione verificati nel commit e audit nella stessa transazione.
- [0153-paired-scale-preparation-and-diary-currentness.md](./0153-paired-scale-preparation-and-diary-currentness.md): WUL-771; catalogo e preparazione Scale TypeScript in sola lettura, selezione corrente e guard transazionale nel diario paired esistente, con garanzia keyless esplicita.
- [0152-profile-contract-platform-boundary.md](./0152-profile-contract-platform-boundary.md): BT-08; dipendenze OS e framework negli adapter host, contratti verificati senza DOM e qualifica delle applicazioni installate distinta.
- [0151-profile-contract-package-topology.md](./0151-profile-contract-package-topology.md): BT-07; pacchetto puro dei contratti profilo già provati, owner Node e conformità condivisa senza nuovi writer o trasformazioni dei dati.
- [0150-patient-profile-pilot-recovery.md](./0150-patient-profile-pilot-recovery.md): BT-06; recupero C15 prima/dopo il pilota, ricevuta storica conservata e autorizzazione corrente verificata senza riattivare sessioni o prove precedenti.
- [0145-rust-gpui-connected-client.md](./0145-rust-gpui-connected-client.md): client Rust/GPUI paired, Windows/Linux espliciti, sblocco v3 e prove old/new; writer e integrazioni mobile restano distinti.

- [0125-explicit-aifa-catalog-download.md](./0125-explicit-aifa-catalog-download.md): propone un aggiornamento AIFA richiesto esplicitamente e basato sulla fonte ufficiale.

- [0123-official-web-ui-navigation-compositions.md](./0123-official-web-ui-navigation-compositions.md): definisce la promozione della UI web con B predefinita, A selezionabile e un confronto sintetico separato.

- [0122-local-provider-host-setup.md](./0122-local-provider-host-setup.md): definisce un comando esplicito dell’host per ammettere, recuperare e revocare Ollama, senza affidare queste azioni ai consumer.
- [0121-function-status-projection.md](./0121-function-status-projection.md): espone lo stato delle funzioni in sola lettura, senza inferenza, credenziali o disponibilità dichiarata in assenza di prove.
- [0120-local-work-profile-onboarding.md](./0120-local-work-profile-onboarding.md): definisce una guida locale deterministica, con anteprima e ripristino del profilo della postazione.

- [0119-anydoc-apple-vision-current-source.md](./0119-anydoc-apple-vision-current-source.md): fissa la precedenza del ripiego PDF AnyDoc + Apple Vision, separato da Fabric, con matrice e provenienza dell’anteprima.

- [0117-headless-portable-agent-first-and-capability-first-fabric.md](./0117-headless-portable-agent-first-and-capability-first-fabric.md): rende Headless/CLI/MCP, progettati per gli agenti e indipendenti dal sistema operativo, un requisito della 0.8.5; definisce un insieme minimo utile attraverso Application Services e riclassifica OCR come funzione indipendente dal modello, con DeepSeek facoltativo.
- [0116-agentic-checkup-status-transition.md](./0116-agentic-checkup-status-transition.md): accetta la prima scrittura agentica non-SOAP soltanto come transizione `pending -> completed|cancelled` di un checkup esistente: servono proposta AIP, conferma UI specifica per l’operazione, CAS, idempotenza e ricevuta PHI-safe; il pacchetto iniziale resta solo documentale.
- [0115-icd11-who-reference-data-adapter.md](./0115-icd11-who-reference-data-adapter.md): accetta un Application Service ICD-11 sotto l’autorità dell’host, con WHO API v2/MMS/release esplicitamente vincolati, uscita dati solo su scelta, cache sul vincolo esatto e trasporto ufficiale separato; il primo pacchetto usa un trasporto sostitutivo e non migra i chiamanti.
- [0114-intelligent-host-aip-mcp-isolation.md](./0114-intelligent-host-aip-mcp-isolation.md): accetta un processo MCP `stdio` modern-only separato e un broker AIP locale come unico futuro passaggio verso Application Services nominati; la prima slice espone soltanto stato non-PHI.
- [0113-recording-visita-trascrizione-locale-085.md](./0113-recording-visita-trascrizione-locale-085.md): accetta registrazione e trascrizione Apple sul dispositivo nel solo target macOS: richiede consenso esplicito, audio limitato in RAM, trascrizione effimera e revisione separata da ogni writer clinico.
- [0112-provider-v2-secret-broker-and-official-cloud-adapters.md](./0112-provider-v2-secret-broker-and-official-cloud-adapters.md): accetta il contratto provider v2, il broker dei segreti con lease effimero e i trasporti ufficiali OpenAI/Anthropic; mantiene i provider remoti spenti per impostazione predefinita e limita la prima operatività a dati sintetici non clinici.
- [0111-deepseek-ocr2-selective-page-routing.md](./0111-deepseek-ocr2-selective-page-routing.md): accetta il routing PDF selettivo e l'adapter DeepSeek-OCR 2 pin-by-digest; ADR 0117 lo riclassifica come adapter opzionale della capability OCR model-agnostic.
- [0110-riapertura-governata-programma-intelligente-085.md](./0110-riapertura-governata-programma-intelligente-085.md): accetta la riapertura governata della 0.8.5 a DeepSeek-OCR 2 selettivo, provider OpenAI/Anthropic ufficiali, MCP/intelligent host, operazioni agentiche, recording e planner semantico; conserva i boundary local-first e impone packet, gate e claim separati.
- [0109-confini-programma-intelligence-fabric-headless-085.md](./0109-confini-programma-intelligence-fabric-headless-085.md): accetta i confini del candidato 0.8.5 tra quattro proposte Fabric, foundation Headless generale non eseguibile e sola eccezione SOAP H1-H10; registra DeepSeek-OCR 2 e runtime OpenAI/Anthropic come `RELEASE_SCOPE_EXCLUDED` e delimita le direzioni future MCP, recording, compliance e query semantiche.
- [0108-piano-canonico-headless-read-only-085.md](./0108-piano-canonico-headless-read-only-085.md): accetta `66/66` come 66 esiti terminali, non come 66 autorizzazioni: i GET network sono soltanto candidati di evidenza e non concedono alcuna operazione; in assenza dei requisiti il percorso rimane chiuso.
- [0107-anydoc-local-attachment-extraction.md](./0107-anydoc-local-attachment-extraction.md): accetta AnyDoc come unica corsia automatica locale per gli allegati; nel runtime 0.8.5 `ocr` e `unavailable` e le route legacy terminano con `410`. Il requisito DeepSeek-OCR 2 resta escluso dalla patch.
- [0106-web-auth-logout-pin-setup-lifecycle.md](./0106-web-auth-logout-pin-setup-lifecycle.md): completa il lifecycle Web P3 per logout esatto, retirement dopo CAS PIN e setup commit-last; non prova runtime o reset PIN.
- [0105-web-auth-process-integrity-assumption.md](./0105-web-auth-process-integrity-assumption.md): accetta per H1a l'assunzione di integrità process-global e registra il residuo di disponibilità e i gate H1b/security.
- [0104-web-lock-revocation-fence-and-credential-transport.md](./0104-web-lock-revocation-fence-and-credential-transport.md): accetta fence process-local per lock Web e binding control/session; runtime e native restano non implementati.
- [0102-document-synthesis-source-authority.md](./0102-document-synthesis-source-authority.md): fissa per Document Synthesis l’insieme delle fonti sotto l’autorità dell’host, le citazioni validate e una ricevuta destinata soltanto alla revisione.
- [0103-headless-clinician-authorized-soap-entry-write.md](./0103-headless-clinician-authorized-soap-entry-write.md): accetta una sola append SOAP locale a conferma clinica monouso; il candidato integra le evidenze H1-H10, senza trasporto Headless generale, authority Fabric o apply per altre capability.
- [0097-active-role-session-and-step-up-authorization.md](./0097-active-role-session-and-step-up-authorization.md): accetta il prerequisito host-owned, inattivo per default, physician-only e operation-scoped per la sola SOAP; non consegna runtime, proof o write.
- [0100-fabric-vs-headless-semantic-plane.md](./0100-fabric-vs-headless-semantic-plane.md): propone di separare i piani Fabric e Headless, con inventari e controlli SHA distinti; non abilita runtime, cloud o applicazione dei risultati.
- [0099-ocr-document-locator-and-source-currentness.md](./0099-ocr-document-locator-and-source-currentness.md): accetta il contratto fail-closed per locator OCR monouso e currentness della sorgente documentale, con DAG O1a-O5, senza autorizzare runtime o apply.
- [0096-owner-sessione-selezione-e-lifetime-broker.md](./0096-owner-sessione-selezione-e-lifetime-broker.md): fissa responsabilità legate alla sessione, selezione canonica e broker dei lease.
- [0095-broker-projection-e-servizi-host-per-capability.md](./0095-broker-projection-e-servizi-host-per-capability.md): fissa il ciclo di vita successivo alla configurazione iniziale, la proiezione del broker e servizi host distinti per funzione.
- [0094-intelligence-fabric-headless-contract-085.md](./0094-intelligence-fabric-headless-contract-085.md): definisce l'Application Service Layer condiviso, separa Fabric e AIP e fissa completezza architetturale e operativa.
- [0092-limite-digest-bound-readiness-ai-locale.md](./0092-limite-digest-bound-readiness-ai-locale.md): accetta un'annotazione distinta da `runtime`; il bracket resta detection best-effort.
- [0089-contratto-intelligence-fabric-e-venue-esecutive.md](./0089-contratto-intelligence-fabric-e-venue-esecutive.md): contratto fabric per capability, venue esplicite, profili egress versionati e ricevute di risoluzione fail-closed.
- [0090-giunture-fabric-trust-onboarding-routing-interazione.md](./0090-giunture-fabric-trust-onboarding-routing-interazione.md): contratti di giuntura per trust paired con revoca host, onboarding provider per classe di credenziale, routing osservabile con fallback negato e interazione clinica review-first.
- [0091-candidato-locale-fabric-admissione-continuita-status.md](./0091-candidato-locale-fabric-admissione-continuita-status.md): limita il candidato all’ammissione di provider locali, alla continuità che si arresta se mancano i requisiti, allo stato paired in sola lettura e a un harness sintetico senza uscita dati né scritture cliniche.
- [0087-registro-proposte-diagnostiche-documentali.md](./0087-registro-proposte-diagnostiche-documentali.md): accetta una base persistente locale separata dalle diagnosi cliniche; non introduce writer, route, UI o applicazione delle proposte.
- [0086-intelligent-scaffold-and-graded-automation-boundary.md](./0086-intelligent-scaffold-and-graded-automation-boundary.md): propone una struttura di supporto indipendente dal modello, chiarimenti che non procedono in assenza dei requisiti e automazione graduata, senza aggiungere runtime.
- [0084-document-diagnoses-review-only.md](./0084-document-diagnoses-review-only.md): sostituisce la compilazione automatica ICD da documenti con proposte da rivedere e rifiuta contenitori ambigui.
- [0082-persistent-expectations-register-v0.md](./0082-persistent-expectations-register-v0.md): accetta il registro persistente host-only delle attese v0 con provenienza univoca e chiusura confermata.
- [0081-fhir-r4-export-v0-contract.md](./0081-fhir-r4-export-v0-contract.md): accetta il contratto verificabile per copertura, parità e validazione locale dell'export FHIR R4 v0.

---

## Quando scrivere un ADR

Scrivi un ADR prima di implementare una modifica che incida sui punti seguenti.
La decisione deve precedere il codice proprio quando tornare indietro sarebbe
costoso o cambierebbe le garanzie del sistema:

- modello di cifratura / key derivation / flow PIN
- confini auth/session
- contratti API native (`/api/v1/*`)
- cambi al modello dati che richiedono migrazioni
- networking locale (discovery/pairing/sync)
- aggiunta/rimozione di dipendenze rilevanti
- qualunque scelta difficile da annullare

---

## Valori di stato

Il campo `Status:` ammette solo questi valori. Lo stato riguarda la decisione,
non costituisce da solo una prova di implementazione:

- **Proposed**: decisione in discussione
- **Accepted**: decisione approvata (implementata o pianificata)
- **Superseded**: decisione sostituita da un ADR più recente

---

## Convenzione nomi

- Usa 4 cifre: `0001-...md`
- Titolo corto e specifico
- Una decisione per ADR

---

## Template

Parti da: `0000-template.md`

Mantieni gli ADR brevi e ordinati, accompagnando chi legge dal problema alla
prima porzione di lavoro verificabile:
- problema -> opzioni -> compromessi -> decisione -> prima implementazione circoscritta

---

## Processo operativo

1. Crea un nuovo ADR con stato **Proposed**
2. Discuti in PR/issue
3. Al merge, aggiorna lo stato a **Accepted**
4. Se sostituito, marca **Superseded** e linka il nuovo ADR

- [0129-function-model-catalog-preferences.md](./0129-function-model-catalog-preferences.md): definisce catalogo dell’host, scelta predefinita per esperienza e variazione occasionale; la UI non ammette modelli.

- [0130-node-test-data-dir-preflight.md](./0130-node-test-data-dir-preflight.md): verifica preventivamente la directory dati del launcher dei test Node e interrompe il percorso se i requisiti non sono rispettati.

- [0138-explicit-data-directory-bootstrap.md](./0138-explicit-data-directory-bootstrap.md): impedisce la copia legacy implicita nelle cartelle dati scelte, preservando la migrazione storica verso il default.

- [0143-strong-unlock-credential.md](./0143-strong-unlock-credential.md): stabilisce passphrase di almeno 15 caratteri, verificatore che non espone il segreto al server, chiave solo in memoria, PIN di conferma separato e kit di recupero, con i tempi di derivazione misurati e l'ordine di consegna.

- [0156-therapy-status-uncertain-client-write.md](./0156-therapy-status-uncertain-client-write.md) — **Accepted (2026-10-21)**: delimita il blocco Web dopo esito incerto, separando abort del client, vita del writer host e confronto tramite CAS.

- [0161 — Porte host e lifecycle GPUI](./0161-gpui-host-ports-lifecycle.md) — Accepted; contratto G-1a.1 e decisione 2 approvata da Leonardo.



- [ADR 0165 — Canale di accesso della chat alla sessione GPUI](0165-native-chat-access-channel.md): confine peer, conferma nativa e concessione monouso C4a.


- [ADR0168 — Comando durevole stato terapia](0168-durable-therapy-status-command.md): C-5a/G-6, receipt/tombstone, tempo host e conservazione attraverso restore; consumer chat escluso.

- [ADR0169 — Clear/delete ambulatori nominati](0169-gpui-ambulatory-destructive-commands.md): piano host congelato, doppia autorità e terminali durevoli; consumer GPUI collegato; qualifica aggregata ancora aperta.

- [ADR 0170: Punti di innesto territoriali](0170-territorial-service-extension-points.md): Proposed; estende 0158 con contratti dei servizi e raccordo WUL-587.
- [ADR 0172: Sessione Web locale del client GPUI](0172-gpui-local-web-session.md): Accepted (17/11/2026); route Web esistenti per interruttori e cancellazione con precondizioni, sessione separata e ritiro locale esatto senza Supervisor.
- [ADR 0173: Autorità e provenienza del ripristino portabile](0173-portable-import-authority-and-audit-origin.md): Accepted (17/11/2026); credenziale fresca, attestazioni inattive e storico importato identificato con eventi locali.
- [ADR 0177: MediFlow utilizzabile ovunque, la Lombardia come modulo](0177-moduli-di-giurisdizione.md): proposto; i pacchetti territoriali di ADR 0158 governano anche le superfici Web di SISS e portali, catalogo farmaci di qualunque agenzia con fonte dichiarata, protesica senza modulo lombardo come seconda consegna.
- [ADR 0178: Conservazione dei dati sanitari](0178-conservazione-dati-sanitari.md): proposto; profilo dal pacchetto territoriale (nessuno, Italia, Lombardia rev04), classificazione unica, scarto del fascicolo solo su conferma con audit, blocchi per contenzioso, finestre che non scendono sotto il minimo.
- [ADR 0180: ATHENA fuori dal nucleo, modelli locali scelti per dominio](0180-athena-fuori-dal-nucleo-modelli-per-dominio.md): accettato; nessun requisito ATHENA o MLX nel nucleo, Treatment Reasoning non disponibile, modelli portabili GGUF scelti per dominio dopo prove proprie, Fabric operativo anche senza modello.
- [ADR 0181: Sign in with ChatGPT come venue del Fabric](0181-sign-in-with-chatgpt-per-il-fabric.md): proposto; chiamata diretta a Responses con token SIWC dietro il gate di egress, senza binario Codex, credenziali nel secret broker, ammissione dopo prove con account reale.
- [ADR 0182: Allergie strutturate del paziente](0182-allergie-strutturate-del-paziente.md): elenco cifrato, schema 9, versione paziente ed audit atomico, contratto di dettaglio per Web e client nativi.
- [ADR 0206: Operatore locale da riga di comando](0206-operatore-locale-da-riga-di-comando.md): accettato; client Web in Node con le credenziali del medico nel Portachiavi, Dossier e schede nuove senza browser, acceso finché il medico non lo spegne, audit `mfop-`.
- [ADR 0207: Solo Web avviato dal launcher, con l'app per iPhone e iPad](0207-solo-web-con-app-mobile.md): accettato; esegue l'ADR 0200 e ritira client Rust/GPUI e app per Mac.
- [ADR 0208: Il modello della voce si installa dal launcher e dal Web](0208-modello-della-voce-da-launcher-e-web.md): accettato; comando confinato `install-model`, proxy degli host del catalogo, tre comandi dal Web al launcher.
- [ADR 0217: Dettare una nota offline su iPhone](0217-dettato-cifrato-su-iphone.md): accettato; audio cifrato sul telefono per 24 ore al massimo.
- [ADR 0218: Trascrivere sul Mac il dettato dell’iPhone](0218-trascrizione-del-dettato-sul-mac.md): accettato; rotta di rete con la capacità `network.compute.visit-draft`, nessun audio o testo su disco, testo in memoria per dieci minuti al massimo.
- [ADR 0219: Rileggere il diario prima di registrare un accesso](0219-diario-riletto-prima-di-registrare.md). Proposta per il rientro da due canali.
- [ADR 0220 · Attese dei referti nella lista di lavoro](0220-attese-dei-referti-nella-lista-di-lavoro.md) propone una lettura locale su richiesta degli esami ancora aperti.
