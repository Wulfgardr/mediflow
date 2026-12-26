# Contribuire a MediFlow

Se lavori al progetto, parti dai dati delle prove, che devono essere sintetici. Non introdurre PHI o PII reali nella repository, nelle fixture, nei log o nelle catture, inclusi screenshot, database esportati e campioni anonimizzati reversibili. Anche gli accessi e la storia delle modifiche vanno protetti.

Per le demo e le schermate usa casi numerati, per esempio «Demo Case 001». Nei file di prova usa segnaposto anche per i codici inventati. Se il test deve verificare il formato del codice fiscale, genera il valore durante la prova con `demoIdentifier` e salva nel risultato solo il segnaposto.

Apri una PR per problema, così riesco a seguire la modifica e le prove. Dimmi cosa non hai verificato e riconosci le fonti esterne in [CREDITS.md](./CREDITS.md).

## Prima di iniziare

Ho scelto local-first, quindi per introdurre invii al cloud, telemetria, chiamate AI remote o sincronizzazione servono richiesta esplicita e documentazione. Se vuoi spostare un confine di sicurezza, prima serve un ADR.

Il lavoro va nella repository pubblica [`Wulfgardr/mediflow`](https://github.com/Wulfgardr/mediflow), unica sede per issue, branch, PR, tag e release. Quella privata precedente è archiviata e non va usata come mirror o destinazione di export. Dati ed artefatti sensibili restano fuori da Git: [SECURITY.md](./SECURITY.md) e [topologia del repository](./docs/repository-topology.md).

Verifica lo stato del worktree e del branch, poi parti da una issue pertinente ed apri un branch dedicato. Lascia intatte le modifiche altrui e separa i lavori concorrenti. Tieni commit e diff piccoli e coerenti, senza refactor laterali, e suddividi il lavoro per risultati verificabili, non per numero di file. Consulta la [mappa della documentazione](./docs/README.md), l’[architettura](./ARCHITECTURE.md) e gli ADR pertinenti. Consulta anche lo stato del sistema e la sicurezza per il componente, ricordando che le fotografie storiche valgono per la revisione indicata. In Linear registra risultato, criteri di accettazione, sequenza e dipendenze. Dopo aver consultato la documentazione, se resta un dubbio, fammi una domanda mirata sul punto aperto. Le prove valgono per la revisione verificata: se cambia un contratto, riesamina quelle interessate. Una consegna tecnica non autorizza da sola l’uso clinico o di dati reali.

## Avvio in locale

Servono Git, Node.js 24.x ed npm. Ollama è opzionale per Patient Insight, Smart Import e Document Synthesis.

```bash
git clone https://github.com/Wulfgardr/mediflow
cd mediflow
nvm use
npm ci
npm run prepare:dependencies
```

Apri `MediFlow.command` su macOS, `MediFlow.cmd` su Windows o `MediFlow.sh` su Linux. Da terminale, senza browser, usa `node scripts/mediflow.mjs --scelta sviluppo --senza-browser` per un albero modificato. Per la produzione usa `node scripts/mediflow.mjs --scelta web --senza-browser`: servono Git pulito e una build verificata della revisione corrente. `--scegli` ignora la preferenza salvata.

Per i test Node che usano il launcher indica una directory sintetica con `MEDIFLOW_DATA_DIR` e puliscila dopo la fine dei processi figli. Per gli harness che preparano direttamente le fixture E2E imposta anche `MEDIFLOW_E2E_DISABLE_LEGACY_COPY=1`. I test devono creare le proprie fixture. Vedi [ADR 0130](./docs/adr/0130-node-test-data-dir-preflight.md).

La pagina Avvio e Ctrl+C arrestano i processi avviati dal lanciatore.

## Verifica

Per guidare una postazione sintetica dalla riga di comando, vedi il [banco di collaudo dell’interfaccia](./docs/ui-cli.md).

Esegui `npm run check:repository-guards` con le dipendenze già preparate. Per lint, tipi e build usa `npm run lint`, `npm run typecheck` e `npm run build`. Usa `npm run lint:full` per vedere anche gli avvisi.

Se cambi un file elencato in una mappa di `docs/formal/`, riesamina la corrispondenza tra modello e codice prima di aggiornare le impronte nella stessa PR.

Aggiungi le prove sul comportamento che hai cambiato. Per le superfici Apple consulta la [guida ai test nativi](./docs/native-testing.md).

Per `/api/v1/*`, aggiorna la specifica nello stesso diff o dichiara `no contract impact`. Incompatibilità e deprecazioni richiedono un ADR nuovo o l’aggiornamento di quello applicabile prima del merge.

Se cambi l’interfaccia, verifica il percorso e la comprensibilità di etichette, descrizioni, azioni e stati per un medico senza conoscenze tecniche, secondo [DESIGN.md](./DESIGN.md#plain-language-for-physicians). Una funzione interagibile richiede un percorso UI esplicito e coerente, con pulsante o CTA e label comprensibile. Se cambia il comportamento o il contratto, aggiorna il documento di riferimento. Se cambia il documento autorevole per un tema, aggiorna la [mappa della documentazione](./docs/README.md).

Prima del rilascio risolvi le voci in `e2e/quarantine.json` o ottieni la decisione prevista da WUL-735. Le proroghe richiedono una decisione.

<details>
<summary>Vincoli per servizi clinici, AI e database</summary>

## Confini tecnici

Per schema e migrazioni segui [ADR 0080](./docs/adr/0080-serialize-sqlite-schema-guards-at-bootstrap.md). Preferisci migrazioni esplicite e verifica schema, route e client. Descrivi nella PR gli endpoint che aggiungi. Per autorizzazioni e log consulta [SECURITY.md](./SECURITY.md).

Se cambi cifratura, derivazione delle chiavi, PIN, auth, sessioni, API native, discovery o networking, oppure un altro confine architetturale durevole, scrivi prima un ADR. Il [modello](./docs/adr/0000-template.md) è nella cartella degli ADR.

Nei percorsi intelligenti l’host governa inferenza ed applicazione. Per le opzioni ammesse consulta [ADR 0129](./docs/adr/0129-function-model-catalog-preferences.md). Usa i flussi ufficiali API e OAuth, rispettando licenze e condizioni di accesso.

Per Headless, AIP, MCP e Mini consulta l’[architettura](./ARCHITECTURE.md) e gli ADR pertinenti nella [mappa](./docs/README.md). Se cambi la transizione di un controllo clinico, verifica l’anteprima MCP e la conferma nella UI Web fidata secondo il contratto e le prove formali pertinenti.

Prima di cambiare o migrare l’archivio, conserva un originale recuperabile e verifica la compatibilità con archivi e client precedenti usando fixture sintetiche.

Se estendi l’OCR, conserva la provenienza delle pagine. Interrompi il flusso quando mancano i requisiti.

Nel Fabric conserva nell’host la scelta del modello e l’autorità di eseguire o applicare il risultato.

Se usi un trasporto simulato, indica quali effetti hai verificato. L’uso di credenziali reali o l’invio di dati richiedono autorizzazione e un flusso ufficiale.

Il [contratto architetturale](./ARCHITECTURE.md) distingue l’inferenza avviata da MediFlow dall’accesso a MediFlow da un host intelligente. Segui i confini di processo del percorso che modifichi.

</details>

## Aprire una PR

Apri una issue, proponi un piano piccolo che dica cosa cambia, quali file tocchi e come verifichi, e usa il [modello di PR](./.github/pull_request_template.md). Raccontami come hai accertato il problema, cosa hai cambiato, le prove svolte, cosa hai osservato e cosa resta non verificato. Chi apre la PR ne risponde e deve saper spiegare scopo e prove. Una consegna è completa quando il percorso funziona nella destinazione dichiarata, compresi avvio, configurazione e collegamenti necessari: distingui verifica, integrazione, pubblicazione e funzionamento.

### Contributi scritti con agenti

Uso anch’io gli agenti e accolgo questi contributi alle stesse condizioni degli altri. Se contribuisci con il loro aiuto, inserisci il trailer `Co-Authored-By` in ogni commit scritto con un agente, indica le fonti in [CREDITS.md](./CREDITS.md) e documenta le prove. Valuto problema, perimetro e prove, non lo stile di scrittura né il sospetto che abbia scritto un agente. L’attribuzione serve per il contributo, non lo stile di scrittura. Il codice va comunque verificato: i test verdi da soli non bastano senza prove sul comportamento cambiato. Indica modello e strumento in fondo alla PR e, per codice, testi o design ripresi da altri, fonte e licenza nella PR e aggiorna [CREDITS.md](./CREDITS.md). Spiego come lavoro nella [pagina sullo sviluppo assistito](./docs/development-usage.md#che-cosa-significa-assistito).
