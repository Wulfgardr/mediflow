---
summary: "Canonical MediFlow documentation entrypoint and precedence map."
read_when:
  - "Starting any MediFlow task and deciding which docs are authoritative."
  - "Updating documentation structure, canonical indices, or repository governance."
---

# Documentazione MediFlow

## Per capire se ti serve

Il [README](../README.md) presenta la cartella clinica e spiega come provare la versione uscita. Il [contratto di prodotto](../PRODUCT.md) entra nei compiti dell'ambulatorio e nei limiti d'uso.

## Per usarlo

- Il [manuale](./MANUALE.md) segue l'avvio, la scheda ed il lavoro con i documenti.
- I [limiti noti](./known-limitations.md) distinguono le funzioni provate dalle condizioni ancora da verificare.
- La [pagina delle release](https://github.com/Wulfgardr/mediflow/releases/latest) dà istruzioni e perimetro della versione disponibile. Il [CHANGELOG](../CHANGELOG.md) distingue le modifiche pubblicate da quelle in preparazione.

## Per modificarlo

- Parti dalla [mappa del codice](./repository-topology.md) se hai già in mente un compito. Per seguire un dato dal browser all'archivio usa l'[architettura](../ARCHITECTURE.md).
- Consulta la [guida ai contributi](../CONTRIBUTING.md) per avvio, prove e PR. Per l'interfaccia usa il [contratto di design](../DESIGN.md).
- Se tocchi accessi, scritture o invii, leggi la [politica di sicurezza](../SECURITY.md) ed il contratto dell'operazione. La [specifica OpenAPI](./openapi/mediflow-v1.yaml) riguarda l'API locale.
- Gli [ADR](./adr/README.md) registrano le decisioni ed il loro stato. L'[ADR 0200](./adr/0200-web-standard-launcher-e-ritiro-app-desktop.md) spiega la scelta del Web ed il ritiro dei client desktop.
- Nella [pagina sullo sviluppo assistito](./development-usage.md) trovi ruoli, attribuzioni e consumi dei modelli. Nei [crediti](../CREDITS.md) trovi le fonti e le licenze.

## Pianificazione corrente

La 0.9.0 è la versione pubblicata. La 0.9.1 è in preparazione: è l'applicazione Web avviata dal launcher, con l'app per iPhone e iPad nell'aspetto Punto d'inchiostro ([ADR 0207](./adr/0207-solo-web-con-app-mobile.md)). Il client Rust/GPUI e l'app per Mac sono usciti dal repository: quello che segue su GPUI descrive decisioni e prove passate.

Nella 0.9.1 il modello della voce si installa dal launcher e dal Web ([ADR 0208](./adr/0208-modello-della-voce-da-launcher-e-web.md)). La chat vede i pazienti a pseudonimi e i nomi si rileggono nella scheda Web sbloccata ([ADR 0194](./adr/0194-profilo-pseudonimizzato-per-la-chat-esterna.md)). App e computer dello studio si aggiornano insieme: un'app non aggiornata non riesce a salvare le prescrizioni su un computer aggiornato. Limite noto: la protezione di un campo che la sessione non ha decifrato sta nel client, non nel server.

Il [contratto della 0.9.1](./releases/0.9.1-contract.md) conserva requisiti, emendamenti e prove. Per le misure delle singole funzioni consulta il [registro della 0.9.1](./quality/intelligence/registro-0.9.1.json), tenendo conto della revisione indicata.

## Stato dei documenti

`CANONICAL` indica il documento di riferimento da aggiornare quando cambia
il tema. `SECONDARY` indica un approfondimento utile che non prevale in caso di
conflitto. `LEGACY` conserva storia o riferimenti visuali, non una decisione
corrente. Lo stato del documento non certifica l’implementazione che descrive.

`CANDIDATE LOCAL` significa integrato nei sorgenti locali, senza attestare
release, tag o promozione. `RELEASE_SCOPE_EXCLUDED` identifica un componente
non pronto escluso dalla patch: non è una funzione consegnata, un requisito
implicito o una voce di roadmap già realizzata.

<details>
<summary>Indice dei contratti e delle evidenze per tema</summary>

## Fonte autorevole per tema

In questa tabella trovi dove cercare una decisione e dove aggiornarla. Le voci
riferite a una prima slice o a una versione precedente ne conservano
l’ambito. Prima di dedurne lo stato corrente occorre leggere gli emendamenti
e le prove pertinenti. Né `CANONICAL` né `ACCEPTED` sono sinonimi di
installato, clinicamente qualificato o pubblicato.

| Tema | File canonico | Stato | Note |
| --- | --- | --- | --- |
| Onboarding progetto | [README.md](../README.md) | `CANONICAL` | Presenta il lavoro ambulatoriale, l’uso senza AI e le scelte che tengono insieme dati, documenti e attività. |
| Contratto prodotto | [PRODUCT.md](../PRODUCT.md) | `CANONICAL` | Definisce finalità, destinatari, compiti e ruoli delle piattaforme. Separa limiti, anti-goal e direzione successiva alla 0.8. |
| Contratto design | [DESIGN.md](../DESIGN.md) | `CANONICAL` | Principi Lume condivisi, adattamenti per piattaforma, stati, accessibilità ed eccezioni intenzionali. |
| Governance e topologia repository | [docs/repository-topology.md](./repository-topology.md) | `CANONICAL` | Indica l’unica repository pubblica operativa e separa runtime, sito di presentazione e artefatti locali che devono restare fuori da Git. |
| Stato completo del sistema | [docs/STATE_OF_THE_SYSTEM.md](./STATE_OF_THE_SYSTEM.md) | `CANONICAL` | Distingue versioni, contratti implementativi e prove legate a una revisione. Mantiene aperta la decisione sul deployment clinico. |
| Visione architetturale stabile | [ARCHITECTURE.md](../ARCHITECTURE.md) | `CANONICAL` | Spiega perché dati, interfacce e funzioni intelligenti abbiano responsabilità separate, fissando i principi stabili. |
| Sicurezza e oscuramento dei dati | [SECURITY.md](../SECURITY.md) | `CANONICAL` | Definisce minacce considerate, protezione dei dati, oscuramento degli identificativi e limiti di log e audit. |
| Processi che elaborano i documenti | [ADR 0198](./adr/0198-document-child-platform-boundary.md) | `PROPOSED` | Propone la ricetta di avvio per Web e Headless. Il 19 novembre 2026 Leonardo ha approvato l’isolamento di rete imposto dal sistema prima della consegna del profilo Windows 11 ARM. L’ADR registra le prove del pacchetto per i tre profili. |
| Indice degli audit di sicurezza pubblici | [docs/security-audits/README.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/security-audits/README.md) | `CANONICAL / INDEX` | Elenca rapporti sanitizzati legati a revisioni esatte. I rapporti sono evidenze secondarie e non prevalgono su SECURITY, ADR o contratti API. |
| Prova del client Web e rinnovo tra schede | [ADR 0199](./adr/0199-web-session-client-proof.md) | `PROPOSED` | Vincola le operazioni protette al documento Web o all’autorità Web del client locale. |
| Lifecycle Web P3 per logout, PIN e setup | [docs/adr/0106-web-auth-logout-pin-setup-lifecycle.md](./adr/0106-web-auth-logout-pin-setup-lifecycle.md) | `CANONICAL / ACCEPTED` | Prevale sul lifecycle P3 incompatibile: logout esatto senza mutare cookie, retirement user-scoped dopo CAS PIN e setup commit-last. Non prova runtime o reset PIN. |
| Piano canonico Headless read-only 0.8.5 | [docs/adr/0108-piano-canonico-headless-read-only-085.md](./adr/0108-piano-canonico-headless-read-only-085.md) | `CANONICAL / ACCEPTED` | Interpreta `66/66` come 66 esiti terminali fail-closed. I 32 GET network restano evidence candidate e non operation grant. |
| Integrita del processo per l'auth web H1a | [docs/adr/0105-web-auth-process-integrity-assumption.md](./adr/0105-web-auth-process-integrity-assumption.md) | `CANONICAL / ACCEPTED` | Fissa l'assunzione process-global, il residuo di disponibilita e i gate H1b/security. Non prova la catena auth completa. |
| Intended purpose e claims guard clinico | [docs/adr/0065-intended-purpose-and-claims-guard.md](./adr/0065-intended-purpose-and-claims-guard.md) | `CANONICAL` | Fissa `WUL-279`: claim consentiti/esclusi su AI, SISS/FSE, cloud, diagnosi, triage, prescrizione e automazione, con guard `check:claims`. |
| Voice visit capture Fluid-style | [docs/adr/0072-voice-visit-capture-fluid-boundary.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0072-voice-visit-capture-fluid-boundary.md) | `CANONICAL / PROPOSED` | Conserva il boundary storico. Il percorso corrente è governato da ADR 0113 e integra Apple on-device review-first. Microfono reale e validazione clinica restano fuori dal claim. |
| Workflow di contribuzione | [CONTRIBUTING.md](../CONTRIBUTING.md) | `CANONICAL` | Definisce il lavoro contributivo, le verifiche richieste e la Definition of Done. |
| Decisioni architetturali | [docs/adr/*.md](./adr/README.md) | `CANONICAL` | Ogni scelta non banale deve vivere qui. |
| Contratto API locale `/api/v1` | [docs/openapi/mediflow-v1.yaml](./openapi/mediflow-v1.yaml) | `CANONICAL` | Spec OpenAPI client-facing. Processo/versioning governati da ADR 0010. |
| Primo write paired profilo paziente | [docs/adr/0052-network-patient-profile-write-boundary.md](./adr/0052-network-patient-profile-write-boundary.md) | `CANONICAL` | Slice per `PUT /api/v1/network/patients/{id}` con paired client, sessione operatore, scope ambulatoriale e `version`. Esclude delete remoto, child CRUD, sync e campi AI/documentali. |
| Write paired diario clinico | [docs/adr/0053-network-diary-entry-write-boundary.md](./adr/0053-network-diary-entry-write-boundary.md) | `CANONICAL` | Slice per read/create/update/soft-delete diario su `/api/v1/network/patients/{id}/entries*` con `entries.version`, capability dedicate, audit PHI-safe e hard delete/attachment/AI fuori scope. |
| Write paired terapie | [docs/adr/0054-network-therapy-write-boundary.md](./adr/0054-network-therapy-write-boundary.md) | `CANONICAL` | Slice per read/create/update/soft-delete terapie su `/api/v1/network/patients/{id}/therapies*` con `therapies.version`, capability dedicate, audit PHI-safe e hard delete/AI/documenti fuori scope. |
| Write paired checkup | [docs/adr/0055-network-checkup-write-boundary.md](./adr/0055-network-checkup-write-boundary.md) | `CANONICAL` | Slice per read/create/update/soft-delete checkup su `/api/v1/network/patients/{id}/checkups*` con `checkups.version`, capability dedicate, audit PHI-safe e hard delete/AI/documenti fuori scope. |
| Write paired osservazioni | [docs/adr/0056-network-observation-write-boundary.md](./adr/0056-network-observation-write-boundary.md) | `CANONICAL` | Slice per read/create/update/soft-delete osservazioni su `/api/v1/network/patients/{id}/observations*` con `observations.version`, capability dedicate, audit PHI-safe e hard delete/AI/documenti fuori scope. |
| Runbook manutenzione OpenAPI | [docs/openapi/README.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/openapi/README.md) | `SECONDARY` | Workflow operativo per mantenere aggiornata la spec durante lo sviluppo. |
| Parity localhost/client Apple | [docs/parity-matrix.md](./parity-matrix.md) | `CANONICAL` | Fotografia corrente di 66 capability (30 full, 13 partial, 23 host-only), manifest QA e gate P6 residuo in `WUL-481`. |
| Recovery UI/parity 0.8 | [docs/analysis/2026-07-27-parity-0.8-recovery-run.md](https://github.com/Wulfgardr/mediflow/blob/v0.9.0/docs/analysis/2026-07-27-parity-0.8-recovery-run.md) | `SECONDARY / RUN RECORD` | Registra candidata locale, responsabilità, prove eseguite e impedimenti della recovery. Non sostituisce la matrice canonica. |
| Provider intelligenti post-0.8 | [docs/analysis/2026-07-28-provider-program-post-0.8-run.md](https://github.com/Wulfgardr/mediflow/blob/v0.9.0/docs/analysis/2026-07-28-provider-program-post-0.8-run.md) | `SECONDARY / RUN RECORD` | Registra stato reale, trust boundary, locality Ollama, auth provider, DAG e gate del programma separato dalla release 0.8. |
| Intelligence Fabric post-0.8 | [docs/analysis/2026-07-29-intelligence-fabric-run.md](https://github.com/Wulfgardr/mediflow/blob/v0.9.0/docs/analysis/2026-07-29-intelligence-fabric-run.md) | `SECONDARY / RUN RECORD` | Registra nucleo, giunture, prove, limiti, packet e stato del candidato locale WUL-522. |
| Matrice runtime AI post-0.8 | [docs/ai-runtime-serving-matrix.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/ai-runtime-serving-matrix.md) | `CANONICAL / POST-0.8 GOVERNANCE` | Distingue compatibilità tecnica, benchmark, osservazione shadow e ammissione all’esecuzione per compito, modello e runtime. |
| Limite digest-bound della readiness AI locale | [docs/adr/0092-limite-digest-bound-readiness-ai-locale.md](./adr/0092-limite-digest-bound-readiness-ai-locale.md) | `CANONICAL / ACCEPTED` | Mantiene bloccata la qualified readiness e classifica il bracket come detection best-effort. |
| Contratto Intelligence Fabric | [docs/adr/0089-contratto-intelligence-fabric-e-venue-esecutive.md](./adr/0089-contratto-intelligence-fabric-e-venue-esecutive.md) | `CANONICAL / ACCEPTED` | Definisce quali funzioni possa servire la Fabric, dove possano essere eseguite e con quali policy di uscita. Ricevute e provenienza rendono osservabile la scelta senza concedere permessi. |
| Onboarding Ollama esplicito | [ADR 0136](./adr/0136-explicit-web-local-provider-onboarding.md) | `CANONICAL / CANDIDATE` | Estende ADR 0122 con verifica e attivazione Ollama da comando Web autenticato, ricevuta, CAS e revoca terminale. Non autorizza download, generazione o qualifica implicita. |
| Giunture Intelligence Fabric | [docs/adr/0090-giunture-fabric-trust-onboarding-routing-interazione.md](./adr/0090-giunture-fabric-trust-onboarding-routing-interazione.md) | `CANONICAL / ACCEPTED` | Collega fiducia e revoca dei dispositivi paired, ammissione dei provider, decisioni di instradamento osservabili e review clinica. |
| Candidato locale Intelligence Fabric | [docs/adr/0091-candidato-locale-fabric-admissione-continuita-status.md](./adr/0091-candidato-locale-fabric-admissione-continuita-status.md) | `CANONICAL / ACCEPTED` | Limita admissione, continuita, stato paired e harness locale senza AI paired, cloud o scritture cliniche. |
| Crosswalk runtime Fabric 0.8.5 | [docs/capability-mapping/fabric-generative-runtime-crosswalk.v1.json](./capability-mapping/fabric-generative-runtime-crosswalk.v1.json) | `CANDIDATE LOCAL / MACHINE-READABLE` | Lega i quattro percorsi `proposal_only` a entrypoint, production root, route, receipt, provenienza e UI. `ocr=unavailable` riguarda la capability Fabric. Il fallback Apple Vision vive nella composizione AnyDoc separata. Non prova release o apply. |
| Receipt storica Fabric non integrata | [docs/capability-mapping/fabric-product-crosswalk-receipt.v1.json](./capability-mapping/fabric-product-crosswalk-receipt.v1.json) | `HISTORICAL EVIDENCE` | Resta immutabile con stato `candidate_not_integrated`. Non descrive e non sostituisce il crosswalk runtime corrente. |
| Fence di revoca Web lock e trasporto credenziali | [docs/adr/0104-web-lock-revocation-fence-and-credential-transport.md](./adr/0104-web-lock-revocation-fence-and-credential-transport.md) | `CANONICAL / ACCEPTED` | Fissa control process-local, binding esatto con il bearer Web fisso e revoca lock fail-closed. Runtime e native restano esclusi. |
| Scrittura SOAP Headless autorizzata dal medico | [docs/adr/0103-headless-clinician-authorized-soap-entry-write.md](./adr/0103-headless-clinician-authorized-soap-entry-write.md) | `CANONICAL / ACCEPTED` | Governa la specifica operazione locale e monouso di append SOAP. Lo stato H1-H10 corrente vive nello Stato del sistema. Non abilita Headless generale, Mini, apply generale o authority Fabric e non trasferisce autorità a F10. |
| Ruolo attivo e step-up SOAP Headless | [docs/adr/0097-active-role-session-and-step-up-authorization.md](./adr/0097-active-role-session-and-step-up-authorization.md) | `CANONICAL / ACCEPTED` | Prerequisito host-owned, inattivo per default, physician-only e limitato alla sola SOAP. Non consegna sessione runtime, proof o write. |
| Piani Fabric e Headless semantico | [docs/adr/0100-fabric-vs-headless-semantic-plane.md](./adr/0100-fabric-vs-headless-semantic-plane.md) | `CANONICAL / PROPOSED` | Separa Fabric governato dall'host e Headless semantico, con inventari e gate SHA distinti. Non abilita runtime, cloud o apply. |
| Confini del programma Fabric e Headless 0.8.5 | [docs/adr/0109-confini-programma-intelligence-fabric-headless-085.md](./adr/0109-confini-programma-intelligence-fabric-headless-085.md) | `CANONICAL / ACCEPTED` | Separa i quattro percorsi Fabric, l'append SOAP, Headless generale, MCP, AnyDoc e funzioni future. F10 usa una policy e un'autorità distinte governate dagli ADR successivi. Gli esiti correnti sono registrati nello Stato del sistema e nelle limitazioni note. |
| Riapertura governata del programma intelligente 0.8.5 | [docs/adr/0110-riapertura-governata-programma-intelligente-085.md](./adr/0110-riapertura-governata-programma-intelligente-085.md) | `CANONICAL / ACCEPTED` | Prevale sulle sole esclusioni incompatibili di ADR 0107-0109 e governa il nuovo split OCR, provider, MCP, agent operations, recording e planner senza promuoverne lo stato di delivery. |
| Routing OCR selettivo DeepSeek-OCR 2 | [docs/adr/0111-deepseek-ocr2-selective-page-routing.md](./adr/0111-deepseek-ocr2-selective-page-routing.md) | `CANONICAL / ACCEPTED / OPTIONAL ADAPTER` | Conserva il contratto selettivo per le pagine `needsOcr`. DeepSeek-OCR 2/CUDA ha stato `OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING`. La 0.8.5 usa Apple Vision locale nella composizione AnyDoc. |
| Provider v2, secret broker e adapter cloud ufficiali | [docs/adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md](./adr/0112-provider-v2-secret-broker-and-official-cloud-adapters.md) | `CANONICAL / ACCEPTED` | Separa lifecycle, secret reference, policy e receipt. La 0.8.5 integra una probe amministrativa exact-intent OpenAI/Anthropic `default OFF`, verificata con transport fake e senza credenziali o rete live. |
| Recording visita e trascrizione locale Apple | [docs/adr/0113-recording-visita-trascrizione-locale-085.md](./adr/0113-recording-visita-trascrizione-locale-085.md) | `CANONICAL / ACCEPTED` | La 0.8.5 integra il percorso macOS 26+ con consenso esplicito, raw audio bounded solo in RAM e transcript review-first senza writer clinico. Microfono reale e validazione clinica non sono provati. |
| Isolamento Intelligent Host, AIP e MCP | [docs/adr/0114-intelligent-host-aip-mcp-isolation.md](./adr/0114-intelligent-host-aip-mcp-isolation.md) | `CANONICAL / ACCEPTED` | Resta autorevole per isolamento, AIP, lease, revoca e hardening del trasporto. Il runtime corrente usa il Supervisor Node portabile di ADR 0117. Il packet macOS #330 non è un requisito aperto della 0.8.5. |
| Adapter ICD-11 WHO locale | [docs/adr/0115-icd11-who-reference-data-adapter.md](./adr/0115-icd11-who-reference-data-adapter.md) | `CANONICAL / ACCEPTED` | Emendamento 2026-09-06: candidato Search su sidecar loopback fisso, opt-in server, senza OAuth o fallback remoto. DTO versionato e cache legata al dataset. Provisioning manuale e prova sul target restano distinti dai test sintetici. |
| Transizione agentica governata dello stato checkup | [docs/adr/0116-agentic-checkup-status-transition.md](./adr/0116-agentic-checkup-status-transition.md) | `CANONICAL / ACCEPTED` | Limita il write alla transizione `pending -> completed\|cancelled`. La 0.8.5 collega preview solo MCP e commit Web trusted con rilettura, step-up, gesto, CAS, idempotenza, audit e receipt. L'agente non riceve proof né esegue il commit. |
| Headless portabile agent-first e Fabric capability-first | [docs/adr/0117-headless-portable-agent-first-and-capability-first-fabric.md](./adr/0117-headless-portable-agent-first-and-capability-first-fabric.md) | `CANONICAL / ACCEPTED` | Nella 0.8.5 collega Supervisor Node, Web standalone, MCP su IPC ereditato e planner in lettura. L’addendum 0.8.6 WUL-696 aggiunge Mini con gli stessi comandi CLI, non nuove capability. Installer, onboarding e host MCP esterni richiedono prove distinte. |
| Intelligence Fabric e controllo headless 0.8.5 | [docs/adr/0094-intelligence-fabric-headless-contract-085.md](./adr/0094-intelligence-fabric-headless-contract-085.md) | `CANONICAL / ACCEPTED` | Definisce Application Services, Fabric e AIP e registra la baseline Fabric `ocr=unavailable`. Il fallback Apple Vision appartiene alla composizione AnyDoc separata. Nessuna fonte autorizza apply. |
| Broker projection e servizi host per capability | [docs/adr/0095-broker-projection-e-servizi-host-per-capability.md](./adr/0095-broker-projection-e-servizi-host-per-capability.md) | `CANONICAL / ACCEPTED` | Fissa lifecycle post-onboarding, broker plaintext minimizzato e servizi capability-specific senza autorizzare runtime o apply. |
| Owner di sessione, selezione e lifetime del broker | [docs/adr/0096-owner-sessione-selezione-e-lifetime-broker.md](./adr/0096-owner-sessione-selezione-e-lifetime-broker.md) | `CANONICAL / ACCEPTED` | Fissa una selezione canonica per sessione medica server, owner volatile e broker per lease senza autorizzare runtime. |
| Autorita per la decisione terminale di review medica | [docs/adr/0098-physician-terminal-review-authority.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0098-physician-terminal-review-authority.md) | `CANONICAL / PROPOSED` | Propone una capability locale stretta, con attestazione, gesto monouso e route non registrata fino a otto gate indipendenti. |
| Autorita della sorgente per Document Synthesis | [docs/adr/0102-document-synthesis-source-authority.md](./adr/0102-document-synthesis-source-authority.md) | `CANONICAL / ACCEPTED` | Fissa source-set host-owned, citazioni con locator validato e receipt finale review-only. Non autorizza runtime o persistenza. |
| Locator OCR e currentness della sorgente documentale | [docs/adr/0099-ocr-document-locator-and-source-currentness.md](./adr/0099-ocr-document-locator-and-source-currentness.md) | `CANONICAL / ACCEPTED` | Accetta `documentSourceRef`, revision ed epoch monotoni e il contratto di currentness riusato dalla nuova estrazione. Non autorizza runtime OCR o apply. |
| Estrazione locale unica degli allegati con AnyDoc | [docs/adr/0107-anydoc-local-attachment-extraction.md](./adr/0107-anydoc-local-attachment-extraction.md) | `CANONICAL / ACCEPTED` | Governa il primo passaggio deterministico locale. La 0.8.5 continua soltanto le pagine PDF `needsOcr` con Apple Vision locale, provenienza e fail-closed. `ocr=unavailable` resta lo stato della capability Fabric separata. |
| Matrice baseline ufficiale GTW/FSE | [docs/fse-gtw-baseline-alignment.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/fse-gtw-baseline-alignment.md) | `CANONICAL` | Gap analysis versionata tra artifact ministeriali `it-fse-support` e stato reale MediFlow. |
| Baseline SISS | [docs/siss-baseline.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-baseline.md) | `CANONICAL` | Stato attuale, fonti ufficiali, matrice del prototipo contestuale e sequenza `WUL-43` -> `WUL-45` -> `WUL-44` -> `WUL-178` -> `WUL-180` per l'integrazione SISS. |
| Fattibilita SSI/A2A SISS oltre `portal-handoff` | [docs/siss-ssi-a2a-feasibility.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-ssi-a2a-feasibility.md) | `CANONICAL` | Boundary ufficiale del filone `WUL-180`: cosa è integrabile davvero con `SSI`, `A2A`, `webapp` e onboarding regionale, e cosa non è ancora dimostrabile con sole fonti pubbliche. |
| Modulo Prescrittivo Regionale | [docs/siss-modulo-prescrittivo-regionale.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-modulo-prescrittivo-regionale.md) | `CANONICAL` | Nota scenario-specific `WUL-181`: chiarisce per il prescrittivo il boundary tra handoff, richiamo della webapp ufficiale, uso di WS/API e UI custom non ancora dimostrata. |
| FSE consultazione e consenso | [docs/siss-fse-consultation-consent.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-fse-consultation-consent.md) | `CANONICAL` | Nota scenario-specific che chiarisce per FSE il boundary tra launcher ufficiale, consenso, ruoli/audit, SEB/eventi e viewer/feed embedded non ancora dimostrato. |
| NAR / Anagrafe Regionale read-only | [docs/siss-nar-anagrafe-readonly-blueprint.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-nar-anagrafe-readonly-blueprint.md) | `CANONICAL` | Blueprint scenario-specific per lookup assistito, eligibility, esenzioni, medici prescrittori e ricettari in modalita read-only, senza sync o write regionali. |
| SGDT/PAI e COT per MMG/SSI | [docs/siss-sgdt-pai-feasibility.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-sgdt-pai-feasibility.md) | `CANONICAL` | Nota scenario-specific che restringe SGDT ai casi PAI/CE-MMG e COT/transizioni documentati, distinguendoli da launcher generici, feed PAI o dispatch COT non dimostrati. |
| Certificati di malattia | [docs/siss-certificati-malattia-feasibility.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-certificati-malattia-feasibility.md) | `CANONICAL` | Nota scenario-specific che separa Web Application / handoff governato da una UI custom o backend-first non ancora dimostrati. |
| Corpus documentale SISS/FSE | [docs/siss-fse-docs-corpus.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/siss-fse-docs-corpus.md) | `CANONICAL` | Governa `WUL-176` e `WUL-179`: catalogo sorgenti, fetch/sync locale fuori Git, placeholder `manual-import` e report di freshness come base documentale delle integrazioni regionali. |
| Integrazione ATHENA-style Treatment Reasoning | [docs/treatment-reasoning-athena-integration.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/treatment-reasoning-athena-integration.md) | `SECONDARY / HISTORICAL` | Conserva il percorso storico rimosso in attuazione dell’ADR 0180. Le istruzioni di provisioning non sono più operative. |
| Parity operativa MLX benchmark-visible | [docs/mlx-operational-parity.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/mlx-operational-parity.md) | `SECONDARY / HISTORICAL` | Conserva la baseline `WUL-165` per MLX generico. Il codice MLX e la precedente eccezione Treatment Reasoning sono rimossi dal prodotto con ADR 0180. |
| Limitazioni note 0.8.5 | [docs/known-limitations.md](./known-limitations.md) | `CANONICAL` | Registra claim ceiling e residui: rete cloud live, host MCP esterni, microfono reale o validazione clinica. Distingue il fallback AnyDoc dal Fabric `ocr=unavailable` e le evidenze sorgente da quelle di pubblicazione. |
| Indice completo Markdown repo | [docs/markdown-index.md](./markdown-index.md) | `CANONICAL` | Permette di trovare i `.md` tracciati per argomento e capire quando consultarli. Non certifica il runtime. |
| Testing app iPhone e iPad | [docs/native-testing.md](./native-testing.md) | `CANONICAL` | Strategia e workflow ufficiale dei test dell'app mobile e delle librerie Swift (XCTest/Xcode). |
| Contratto design Lume macOS | [docs/design/lume/06-macos-apple-contract.md](https://github.com/Wulfgardr/mediflow/blob/0652419dac144340a9340ee0d75ce89130941cec/docs/design/lume/06-macos-apple-contract.md) | `LEGACY` | Storia dell'app per Mac, uscita con l'ADR 0207. Contratto Lume per l'app macOS reale e la sua evoluzione in superficie nativa primaria: oggi la card clinica opaca è consegnata, mentre componenti interni e gate visuali restano parziali. La feature parity resta governata dai documenti dedicati. |
| Verify loop e smoke paired mobile home-base | [docs/mobile-home-base-smoke.md](./mobile-home-base-smoke.md) | `SECONDARY` | Runbook operativo: gate headless sintetici obbligatori sul boundary di rete e smoke iPhone/iPad opzionale contro `home-base` reale. |
| App iPhone e iPad, test e TLS locale | [Test Swift e mobile](./native-testing.md), [smoke mobile](./mobile-home-base-smoke.md) |
| Compliance/GDPR/FHIR | [docs/COMPLIANCE.md](./COMPLIANCE.md) | `CANONICAL` | Quadro documentale dei requisiti GDPR/FHIR e delle condizioni di scambio. |
| Manuale utente medico | [docs/MANUALE.md](./MANUALE.md) | `CANONICAL` | Descrive l’uso dal punto di vista del medico, entro le condizioni di impiego del prodotto. |
| ADR native token bootstrap secure-first | [docs/adr/0014-native-token-bootstrap-secure-first.md](./adr/0014-native-token-bootstrap-secure-first.md) | `CANONICAL` | Precedenza secure-first del token native (`Keychain -> config -> legacy`) e failure mode espliciti. |
| ADR audit taxonomy minima | [docs/adr/0015-audit-taxonomy-minimum-catalog.md](./adr/0015-audit-taxonomy-minimum-catalog.md) | `CANONICAL` | Catalogo audit `audit.v1`, schema evento minimo e confini PHI-safe per log e audit record. |
| ADR backup artifact v1 manifest/preflight | [docs/adr/0016-backup-artifact-v1-manifest-preflight.md](./adr/0016-backup-artifact-v1-manifest-preflight.md) | `CANONICAL` | Artifact backup JSON v1 con manifest, checksum e restore preflight server-side. |
| ADR backup notturno via `launchd` | [docs/adr/0022-nightly-backup-via-macos-launchd.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0022-nightly-backup-via-macos-launchd.md) | `CANONICAL` | Thin slice `WUL-30`: schedulazione notturna macOS via LaunchAgent utente e runner headless locale. |
| ADR retention backup keep-last-N | [docs/adr/0023-backup-retention-policy-keep-last-n.md](./adr/0023-backup-retention-policy-keep-last-n.md) | `CANONICAL` | Thin slice `WUL-31`: retention automatica limitata ai backup scheduler-owned con preview dry-run e cleanup tracciato. |
| ADR policy lockout auth | [docs/adr/0017-auth-lockout-policy.md](./adr/0017-auth-lockout-policy.md) | `CANONICAL` | Policy lockout condivisa tra web e macOS: soglia, finestra, durata e contratto errori `401/423`. |
| ADR AI Patient Insight full-auto/manual Pro | [docs/adr/0018-ai-insight-full-auto-and-pro-settings.md](./adr/0018-ai-insight-full-auto-and-pro-settings.md) | `CANONICAL` | Budget configurabili e persistenti per AI Patient Insight, con thin slice limitata a settings UI + runtime builder/generation. |
| ADR native patient insight markdown contract | [docs/adr/0019-native-patient-insight-markdown-contract.md](./adr/0019-native-patient-insight-markdown-contract.md) | `CANONICAL` | Il client macOS salva `aiSummary` in markdown con citazioni, mantenendo compatibilita col consumer web attuale e rinviando l'envelope raw persistito. |
| ADR AI insight source hierarchy and conflict rules | [docs/adr/0020-ai-insight-source-hierarchy-and-conflict-rules.md](./adr/0020-ai-insight-source-hierarchy-and-conflict-rules.md) | `CANONICAL` | Formalizza la gerarchia delle fonti cliniche e le regole di conflitto/fallback per `AI Patient Insight`, gia applicate dal builder corrente. |
| ADR terminology registry locale in settings JSON | [docs/adr/0021-terminology-registry-in-settings-json.md](./adr/0021-terminology-registry-in-settings-json.md) | `CANONICAL` | Registry locale terminologie versionato in `settings`, senza migrazioni, con update admin auditabile e read-path usato da `systems/search/resolve`. |
| ADR web/core stabilization before next version bump | [docs/adr/0024-web-core-stabilization-before-next-version-bump.md](./adr/0024-web-core-stabilization-before-next-version-bump.md) | `CANONICAL` | Sequenza di consolidamento web/core prima del prossimo version bump: helper condivisi per patient payload/structured fields, `typecheck` canonico e split incrementale dei god files. |
| ADR SISS local adapter contract and error taxonomy | [docs/adr/0025-siss-local-adapter-contract-and-error-taxonomy.md](./adr/0025-siss-local-adapter-contract-and-error-taxonomy.md) | `CANONICAL` | Foundation locale del filone SISS: azioni tipizzate, error taxonomy stabile, retry transiente e metadata audit redatti prima dell'integrazione UI. |
| ADR boundary integrazione nativa SISS oltre `portal-handoff` | [docs/adr/0045-siss-native-integration-boundary-requires-qualified-ssi.md](./adr/0045-siss-native-integration-boundary-requires-qualified-ssi.md) | `CANONICAL` | Fissa il boundary `WUL-180`: la vera integrazione nativa SISS/FSE richiede scenari approvati, qualifica/provisioning coerenti col contesto `SSI`, e non puo essere trattata come semplice consumo libero del backend regionale. |
| ADR first slice prescrittivo regionale `webapp-assisted` | [docs/adr/0046-modulo-prescrittivo-regionale-first-slice-webapp-assisted.md](./adr/0046-modulo-prescrittivo-regionale-first-slice-webapp-assisted.md) | `CANONICAL` | Fissa la decisione `WUL-181`: il primo step oltre l'handoff per il prescrittivo usa il percorso ufficiale della webapp regionale e non una UI custom MediFlow. |
| ADR Graphite workbench come unica shell web ufficiale | [docs/adr/0047-graphite-workbench-single-official-web-shell.md](./adr/0047-graphite-workbench-single-official-web-shell.md) | `CANONICAL` | Decisione storica `WUL-196`, ora superata per la root entry da ADR 0060. Resta utile per il principio no-selector. |
| ADR Kree8 cockpit live root entry | [docs/adr/0060-kree8-cockpit-live-root-entry.md](./adr/0060-kree8-cockpit-live-root-entry.md) | `CANONICAL` | Fissa `WUL-272`: la root web `/` mostra il cockpit Kree8 direttamente dal lanciatore locale, senza selector visuale e mantenendo la sicurezza runtime. |
| ADR clinical agenda bridge Zimbra/iCloud | [docs/adr/0061-clinical-agenda-bridge-zimbra-icloud.md](./adr/0061-clinical-agenda-bridge-zimbra-icloud.md) | `CANONICAL` | Fissa `WUL-275`: la cockpit Kree8 puo leggere solo cache evento locali Zimbra/iCloud e mostrare candidati clinici reviewable, senza import cieco, mail scan o scritture cliniche. |
| ADR dominio prescrizioni prestazioni | [docs/adr/0062-service-prescriptions-domain.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0062-service-prescriptions-domain.md) | `CANONICAL` | Fissa `WUL-277`: visite, esami, imaging, riabilitazione e screening prescritti hanno un dominio separato da terapie farmacologiche e protesica. |
| ADR itemizzazione prestazioni e matching repertorio | [docs/adr/0064-service-prescription-itemization-and-catalog-matching.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0064-service-prescription-itemization-and-catalog-matching.md) | `CANONICAL` | Fissa `WUL-278`: le prescrizioni di prestazione restano contenitori documentali ma possono avere item figli codificabili e matchabili contro un repertorio locale importato. |
| ADR intended purpose e claims guard clinico | [docs/adr/0065-intended-purpose-and-claims-guard.md](./adr/0065-intended-purpose-and-claims-guard.md) | `CANONICAL` | Fissa `WUL-279`: registra intended purpose, claim consentiti/esclusi e guard repo-local `check:claims` per prevenire overclaim su AI, SISS/FSE, cloud, diagnosi, triage, prescrizione e automazione. |
| ADR voice visit capture Fluid-style | [docs/adr/0072-voice-visit-capture-fluid-boundary.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0072-voice-visit-capture-fluid-boundary.md) | `CANONICAL / PROPOSED` | Conserva il confine storico local-first. La 0.8.5 usa l'implementazione Apple on-device review-first governata da ADR 0113, senza writer clinico automatico. |
| ADR ATHENA e modelli locali per dominio | [ADR 0180](./adr/0180-athena-fuori-dal-nucleo-modelli-per-dominio.md) | `CANONICAL` | Rimuove ATHENA dal nucleo, lascia Treatment Reasoning indisponibile e governa la scelta dei modelli locali per dominio. |
| ADR astrazione provider AI e boundary egress | [docs/adr/0077-ai-provider-abstraction-and-egress-anonymization-boundary.md](./adr/0077-ai-provider-abstraction-and-egress-anonymization-boundary.md) | `CANONICAL` | Mantiene il confine tra provider e uscita dei dati. Nella 0.8.5 adapter e probe amministrativa exact-intent OpenAI/Anthropic sono `default OFF` e verificati con transport fake, senza prova di credenziali, rete live o retention. |
| ADR scaffold intelligente e automazione graduata | [docs/adr/0086-intelligent-scaffold-and-graded-automation-boundary.md](./adr/0086-intelligent-scaffold-and-graded-automation-boundary.md) | `CANONICAL` | Decisione `Accepted` post-0.8: separa pipeline locale, proposta, chiarimento, anteprima, autorizzazione e scrittura applicativa registrata. Non modifica il candidato 0.8. Inbox conversazionale e automazione graduata restano roadmap. |
| ADR registro delle proposte diagnostiche documentali | [docs/adr/0087-registro-proposte-diagnostiche-documentali.md](./adr/0087-registro-proposte-diagnostiche-documentali.md) | `CANONICAL` | Decisione `Accepted`: schema, migrazione, bootstrap, backup/restore e purge includono la foundation locale separata dalle diagnosi cliniche. Writer, route, UI, transizioni e applicazione restano assenti. |
| ADR router PDF deterministico per pagina | [docs/adr/0088-deterministic-pdf-page-router.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0088-deterministic-pdf-page-router.md) | `CANONICAL / SUPERSEDED FOR ATTACHMENT EXTRACTION` | Conserva la decisione storica del router per pagina. ADR 0107 governa il percorso automatico incluso e non autorizza da solo un runtime OCR. |
| ADR limite digest-bound della readiness AI locale | [docs/adr/0092-limite-digest-bound-readiness-ai-locale.md](./adr/0092-limite-digest-bound-readiness-ai-locale.md) | `CANONICAL / ACCEPTED` | Definisce un'annotazione di readiness distinta dallo stato `runtime`. Il bracket resta detection best-effort. |
| ADR Lume lingua di design di destinazione | [docs/adr/0078-lume-lingua-di-design-di-destinazione.md](./adr/0078-lume-lingua-di-design-di-destinazione.md) | `CANONICAL` | Decisione `Accepted`: Lume è il canone di destinazione. L'adozione su web e native è progressiva e non equivale alla chiusura L0-L6. |
| ADR attese locali e collegamento prestazione-risultato | [docs/adr/0079-local-open-loops-and-result-link.md](./adr/0079-local-open-loops-and-result-link.md) | `CANONICAL` | Decisione accettata e prima slice web locale consegnata. Il registro persistente resta una decisione distinta. |
| ADR contratto export FHIR R4 v0 | [docs/adr/0081-fhir-r4-export-v0-contract.md](./adr/0081-fhir-r4-export-v0-contract.md) | `CANONICAL` | Decisione `Accepted`: fissa matrice di copertura, parità web/native e gate locale esterno per l'export-only v0. Non introduce claim FSE. |
| ADR registro persistente delle attese v0 | [docs/adr/0082-persistent-expectations-register-v0.md](./adr/0082-persistent-expectations-register-v0.md) | `CANONICAL` | Decisione `Accepted`: definisce un registro host-only con provenienza univoca, matching fail-closed e chiusura confermata. Non dichiara runtime consegnato. |
| ADR ritiro preview profiles funzionali su `main` | [docs/adr/0050-functional-preview-profiles-retired-on-mainline.md](./adr/0050-functional-preview-profiles-retired-on-mainline.md) | `CANONICAL` | Fissa `WUL-199`: il workbench ufficiale non espone piu preview profiles runtime. AI e Smart Import restano live e il contesto paziente SISS diventa stabile nella scheda paziente. |
| ADR architettura shared Apple client e runtime `home-base` packaged | [docs/adr/0048-apple-shared-client-architecture-and-home-base-runtime.md](./adr/0048-apple-shared-client-architecture-and-home-base-runtime.md) | `CANONICAL` | Governa `WUL-188`: core Apple condiviso, shell distinte per macOS/iPhone/iPad, Mac packaged come nodo `home-base` autorevole, client mobili paired senza accesso diretto a SQLite e parity non-AI estesa via `/api/v1/network/*`. |
| ADR corpus documentale SISS/FSE locale | [docs/adr/0049-siss-fse-document-corpus-and-local-mcp-layer.md](./adr/0049-siss-fse-document-corpus-and-local-mcp-layer.md) | `CANONICAL` | Fissa `WUL-176`: prima corpus locale/versionato e fetch/sync controllato, poi eventuale MCP solo sopra un corpus approvato, non scraping live come sorgente primaria. |
| ADR PIN rotation via client-side rewrap | [docs/adr/0026-pin-rotation-via-client-side-rewrap.md](./adr/0026-pin-rotation-via-client-side-rewrap.md) | `CANONICAL` | Cambio PIN zero-knowledge: il client riavvolge la stessa master key con un nuovo KEK derivato dal nuovo PIN, senza ricifrare i dati clinici. |
| ADR local-only default e network home-base opt-in | [docs/adr/0034-local-only-default-and-network-home-base-opt-in.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0034-local-only-default-and-network-home-base-opt-in.md) | `CANONICAL` | Governa `WUL-117`: `local-only` resta il default, `network home-base` diventa una modalita esplicita su LAN fidata, il nodo paired è autorevole solo in modalita network e la first thin slice resta read-only prima di replica/sync. |
| ADR thin slice replica network home-base come snapshot mirror | [docs/adr/0035-network-replica-thin-slice-snapshot-mirror.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0035-network-replica-thin-slice-snapshot-mirror.md) | `CANONICAL` | Governa `WUL-120`: la first thin slice di replica resta uno snapshot mirror governato con fallback locale esplicito e manual review, senza introdurre ancora sync record-level o multi-master. |
| ADR thin slice identity network con credenziali nodo e scope esplicito | [docs/adr/0036-network-identity-thin-slice-node-credentials-and-ambulatory-scope.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0036-network-identity-thin-slice-node-credentials-and-ambulatory-scope.md) | `CANONICAL` | Governa `WUL-122`: pairing device e login operatore restano separati, l'identita minima riusa i `users` locali del nodo e lo scope clinico `network` viene risolto come `session-context-else-node-default`. |
| ADR boundary auth del primo data plane network read-only | [docs/adr/0038-network-readonly-data-plane-auth-boundary.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0038-network-readonly-data-plane-auth-boundary.md) | `CANONICAL` | Governa `WUL-150`: bootstrap pairing PHI-safe, conferma locale esplicita, credenziale dedicata del device paired e primo accesso read-only ai pazienti che richiede sempre paired client + sessione operatore. |
| ADR nuova anagrafica da documento reviewable | [docs/adr/0042-document-driven-new-patient-review-and-prudent-therapy-persistence.md](./adr/0042-document-driven-new-patient-review-and-prudent-therapy-persistence.md) | `CANONICAL` | Fissa il create-flow document-driven della nuova anagrafica: review esplicita prima del salvataggio, riconciliazione locale ICD/AIFA e persistenza strutturata solo per le terapie abbastanza confermate. |
| ADR patient import decision contract | [docs/adr/0051-patient-import-decision-contract-between-review-and-persistence.md](./adr/0051-patient-import-decision-contract-between-review-and-persistence.md) | `CANONICAL` | Formalizza la thin slice `WUL-167`: contratto `patient import decision` tra review documentale e apply prudente, distinguendo target `create/merge/review` e write strutturate vs note-only. |
| ADR fallback OCR Apple Vision macOS-only | [docs/adr/0059-macos-apple-vision-ocr-fallback.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0059-macos-apple-vision-ocr-fallback.md) | `CANONICAL / SUPERSEDED FOR ATTACHMENT EXTRACTION` | Conserva la pipeline storica, sostituita da AnyDoc come primo passaggio. La 0.8.5 integra Apple Vision localmente sulle sole pagine PDF `needsOcr`. Non promuove dati clinici e non dichiara parity OCR multipiattaforma. |
| ADR local evidence absorption layer | [docs/adr/0057-local-evidence-absorption-layer.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0057-local-evidence-absorption-layer.md) | `CANONICAL` | Proposed ADR per `WUL-213`: introduce il layer locale di assorbimento/retrieval sopra allegati e diario, senza training, cloud runtime, PHI in repo o auto-write clinici da testo libero. |
| ADR manual evidence reabsorb affordance | [docs/adr/0058-manual-evidence-reabsorb-affordance.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0058-manual-evidence-reabsorb-affordance.md) | `CANONICAL` | Proposed ADR per `WUL-220`: definisce una futura affordance manuale e auditabile per riassorbire singole fonti invalidated/superseded senza job opachi, PHI nei log o scritture cliniche strutturate. |

</details>

## File sovrapposti o secondari

`docs/index.html` resta una
pagina visuale legacy per consultazione rapida. Per le decisioni architetturali
consulta invece i documenti di riferimento.

## Manutenzione dei documenti

Registra le decisioni durature nelle ADR. Per la direzione del prodotto, consulta
l’[ADR 0185](./adr/0185-rotta-di-mediflow.md). Quando un `.md` viene aggiunto, rimosso o
rinominato, aggiorna l’[docs/markdown-index.md](./markdown-index.md). Se cambia il
riferimento autorevole di un tema, aggiorna questa mappa. In caso di
contrasto prevale il documento canonico indicato, nel proprio ambito.

Per ChatGPT, [ADR 0126](./adr/0126-chatgpt-account-control-plane.md) governa il controllo account senza inferenza e
[ADR 0134](./adr/0134-chatgpt-subscription-synthesis-execution.md) il percorso di esecuzione distinto, con decisioni candidate
e gate di ammissione: le sue prove vanno lette per data e revisione.
[ADR 0135](./adr/0135-native-ai-configuration-authority.md) riguarda configurazione AI nativa e grant dell’host, non
un’autorizzazione implicita derivata dall’account.

## Isolamento del launcher dei test Node

[ADR 0130](./adr/0130-node-test-data-dir-preflight.md) stabilisce il preflight MEDIFLOW_DATA_DIR per
scripts/run-strip-types.mjs --test e attribuisce la responsabilità del
cleanup delle fixture. La separazione del percorso di test evita di
confondere i suoi dati con quelli dell’applicazione.

[ADR 0138](./adr/0138-explicit-data-directory-bootstrap.md) impedisce al runtime
di copiare un database legacy nella cartella dati scelta esplicitamente.
Copre anche il primo avvio nativo. Non qualifica da solo la separazione
tra archivi, sessioni e copie di sicurezza.

[ADR 0140](./adr/0140-synthetic-plugin-feasibility.md) documenta la fattibilità
WUL-756 di un plugin con soli esempi inventati. Il
[pacchetto sintetico](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/plugins/mediflow-synthetic/README.md) conserva setup,
prove e limiti: non qualifica host reale, accesso clinico o distribuzione.

- [Punto d’inchiostro](./design/punto-inchiostro/README.md): specifica visiva e asset della famiglia MediFlow.

La [verifica finita del cambio di stato terapia](./formal/therapy-status/README.md)
collega statechart, modello TLA+/TLC e test del controller/HTTP al runtime
indicato. Ne dichiara assunzioni e limiti, senza qualificare l’intera applicazione.

[ADR 0159](./adr/0159-plugin-local-ui-navigation.md) definisce il candidato
WUL-757 con sola navigazione nella UI fidata separata. Il
[pacchetto locale](../plugins/mediflow-local-ui/README.md) distingue template,
build ammessa, configurazione dei client e prove ancora necessarie. Non
amplia il grant profilo esistente né dichiara ammissione clinica o pubblicazione.

[Il broker sintetico della scheda](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/chat-card-broker.md) documenta il profilo
chiuso e il consenso sui byte finali dell'unità 2b, con prove limitate alle fixture.
[ADR 0160](./adr/0160-mediflow-in-desktop-chat.md) propone il nuovo client nelle
chat desktop: contesto pseudonimizzato, ricomposizione nativa raccomandata,
Touch ID/PIN nativi e mapping solo di sessione. Il secondo round integra
esiti R/L per host, importazione documentale, Fabric, catalogo delle viste,
budget di prestazione e pubblicazione. Resta Proposed. Qualifica sintetica,
approvazione delle directory e ammissione clinica sono passaggi distinti.
Il telecomando di ADR 0159 conserva il suo confine.
Nella 0.9.1 la ricomposizione dei nomi avviene nella scheda Web sbloccata
(emendamento D3 dell'ADR 0194).

Il [contratto porte e lifecycle GPUI](./adr/0161-gpui-host-ports-lifecycle.md)
preparava G-1a.1: discovery versionata, scope e cancellazione comune. Resta
come storia del client GPUI, uscito con l'ADR 0207.

Il recupero dell’autorità native dopo un nuovo login è circoscritto da
[ADR 0164](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0164-native-inference-authority-retirement.md) e dal
[contratto OpenAPI dedicato](openapi/native-authority-retirement-v1.json).

Il [contratto clear/delete ambulatori](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/ambulatory-destructive-commands.md) distingue anteprima host, conferma nominata e recupero dei terminali. Il client GPUI che doveva usarlo è uscito con l'ADR 0207.

## Punti di innesto territoriali, accettazione del 30 ottobre 2026

- [adr/0170-territorial-service-extension-points.md](./adr/0170-territorial-service-extension-points.md): ADR Accepted il 30/10/2026: nove punti di innesto e manifesto dei servizi, estensione di 0158.
- [territorial/lombardia-services-and-prerequisites.md](./territorial/lombardia-services-and-prerequisites.md): Dodici servizi, priorità PRREG/GCM e prerequisiti Ente/Software House ancora aperti.
- [territorial/italia-generico-paper-test.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/territorial/italia-generico-paper-test.md): Prova sulla carta del solo profilo nazionale FSE/INI e SAC, senza servizi regionali.
- [territorial/aria-letter-draft.md](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/territorial/aria-letter-draft.md): Bozza non inviata delle domande ad ARIA, senza richiesta di accesso.
