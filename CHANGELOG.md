# Changelog

Questo file raccoglie le modifiche principali di MediFlow.

Il formato segue [Keep a Changelog](https://keepachangelog.com/en/1.0.0/);
le versioni seguono [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [0.9.1]

La 0.9.1 è il Web locale avviato dal launcher su macOS, Windows e Linux,
con l'app per iPhone e iPad nell'aspetto nuovo. Il client GPUI e l'app per
Mac non ci sono più
([ADR 0207](./docs/adr/0207-solo-web-con-app-mobile.md)).

Il [contratto della 0.9.1](./docs/releases/0.9.1-contract.md) descrive le
funzioni distribuite e i sistemi su cui vengono provate. La [pagina delle
release](https://github.com/Wulfgardr/mediflow/releases) raccoglie i pacchetti pubblicati.

### Aggiornamento dalla 0.9.0

- Prima di aggiornare, apri **Impostazioni → Backup** nella 0.9.0 e scegli
  **Crea backup completo cifrato**. Conserva il kit di recupero corrispondente
  e tieni separata la chiave cartacea. Al primo avvio la 0.9.1 salva una copia
  dell’archivio originale prima di aggiornare lo schema da 3 a 18.
- Per tornare alla 0.9.0, conserva a parte l’archivio aggiornato e riapri
  la copia iniziale oppure ripristina il backup completo cifrato creato con
  la 0.9.0 prima dell’aggiornamento. La 0.9.0 rifiuta in anteprima un backup
  portabile `.mediflow` esportato dalla 0.9.1.
  Per rileggere le voci scritte dopo l’aggiornamento, usa la 0.9.1.
- Nella 0.9.1 il backup completo cifrato viene scritto a blocchi. In Chrome o
  Edge scegli dove salvare il file `.mediflow-recovery`. La 0.9.1 può leggere
  anche i backup completi cifrati della 0.9.0.
  [Recuperare l’archivio su un computer nuovo](./docs/backup-restore-drill.md#backup-completo-dopo-la-perdita-del-computer)
- Aggiorna insieme MediFlow sul computer dello studio e l'app su iPhone e
  iPad. Un'app non aggiornata non salva le prescrizioni su un computer
  aggiornato e chiede di aggiornarla; quanto scritto resta nel modulo.

### Avvio

- Prima di compilare o copiare il runtime di produzione, un controllo dei soli
  metadati rifiuta archivi DB/SQLite e sidecar, directory dati o ambienti privati
  e alias non ammessi. Il controllo precede anche la verifica delle dipendenze
  nel comando `npm run build`; un input rifiutato richiede un'area di build pulita.
  La DerivedData Mac predefinita rimane esterna ai sorgenti
  ([guida nativa](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/native-launch.md)).
- Un solo lanciatore per macOS, Windows e Linux: `MediFlow.command`,
  `MediFlow.cmd` e `MediFlow.sh` chiedono come vuoi usare MediFlow e avviano
  la build di produzione nell'uso ordinario. La configurazione sta nella
  cartella utente del sistema, fuori dall'archivio clinico. I vecchi `Start_MediFlow.command`
  e `Start-MediFlow.ps1` non esistono più
  ([#529](https://github.com/Wulfgardr/mediflow/pull/529)).
- Con il client GPUI e l'app per Mac escono dal repository anche i loro
  pacchetti, workflow e prove, compreso il pacchetto Mac preparabile senza
  Xcode completo ([#537](https://github.com/Wulfgardr/mediflow/pull/537)).
- Nel launcher la riga «iPhone e iPad» dice se il collegamento è acceso,
  quanti dispositivi sono abbinati e quando c'è stato l'ultimo contatto.

### Accesso per agenti

- In **Da decidere → Seduta del giorno** il medico apre la cartella del kit,
  rilegge i tratti senza paziente e sceglie quali collegare a una scheda o
  scartare. I tratti per conto di terzi compaiono a parte. Il browser conserva
  le decisioni cifrate anche dopo una nuova importazione della stessa seduta.
  [Seduta del giorno](https://github.com/Wulfgardr/mediflow/pull/1178)
- L’operatore Dossier acquisisce automaticamente un gruppo solo se ogni
  documento identifica il paziente con lo stesso codice fiscale. Per creare
  una scheda verifica anche l’identità proposta sul documento. I gruppi incerti
  restano da confermare nel Web. [Identità nel Dossier](https://github.com/Wulfgardr/mediflow/pull/1181)
- Quando il kit propone un codice ICD-11 per una diagnosi già codificata nel
  documento, il Dossier Web mostra entrambi i codici. Il medico può conservare il codice
  del documento, confermare o correggere quello proposto oppure registrare la
  diagnosi senza codice. MediFlow verifica la scelta ICD-11 nel catalogo OMS
  locale. La proposta attende la scelta del medico anche dopo un deposito
  tramite l’operatore o il comando «Accetta il verificato e applica».
  [Codici proposti nel Dossier](https://github.com/Wulfgardr/mediflow/pull/1183)
- Dal plugin di navigazione il medico può chiedere di aprire **Quadro paziente**,
  **Sintesi dei documenti** o **Smart Import**. Conferma nella scheda Web
  già aperta, dove sceglie le fonti e decide quando avviare la generazione.
  [Aprire le tre funzioni dalla chat](https://github.com/Wulfgardr/mediflow/pull/1185)
- Con il consenso del medico, la chat esterna riceve il profilo
  pseudonimizzato nei limiti del mandato. Le note, le trascrizioni e i PDF forniti dall’agente
  attendono il medico in **Da decidere**. Il medico esamina i contenuti prima
  che entrino nella cartella. [Profilo](https://github.com/Wulfgardr/mediflow/pull/1055) · [Revisione](https://github.com/Wulfgardr/mediflow/pull/1056)
- La chat lavora con gli pseudonimi. I nomi si rileggono nella scheda Web
  sbloccata che ha confermato l'accesso
  ([ADR 0194](./docs/adr/0194-profilo-pseudonimizzato-per-la-chat-esterna.md#ricomposizione-nella-scheda-web-sbloccata)).
- Il mandato di un agente dura fino a 24 ore. Lo interrompono «Blocca»,
  la revoca in Impostazioni → Agenti o la scadenza. «Esci», il blocco per
  inattività, la chiusura del browser e il riavvio non lo interrompono: l’agente
  continua a depositare in **In arrivo** fino alla scadenza
  ([ADR 0190](./docs/adr/0190-mandato-agenti-e-cassetta-della-visita.md)).
- **Da decidere** riunisce le visite depositate dagli agenti (filtro Visite,
  l'ex «In arrivo») e la revisione Dossier (filtro Documenti). Ogni voce di
  una visita si decide da sola con **Tieni**, **Correggi** o **Scarta**, con
  il passaggio della fonte accanto. «Applica la visita» resta per la visita
  intera. Se Correggi cambia il farmaco o il principio attivo, i codici AIC e
  ATC depositati non entrano in scheda; una diagnosi o un'esenzione già in
  scheda mostra «Già in scheda.». Una prima visita si applica ancora per
  intero ([ADR 0202](./docs/adr/0202-da-decidere-e-decisione-voce-per-voce.md)).
- Il riquadro di conferma con Touch ID si apre solo se il codice fiscale
  della scheda e l'elenco delle voci coincidono con il piano che verrà
  scritto. Una voce in più, in meno o diversa, o la scheda di un altro
  paziente, chiudono il riquadro senza firma e senza scrittura. Su una visita
  già decisa in parte la conferma non parte e la visita si finisce dal Web
  ([ADR 0191](./docs/adr/0191-conferma-da-chat-e-cassetta-senza-finestra.md),
  [#1115](https://github.com/Wulfgardr/mediflow/pull/1115)).
- **Invia a Codex** identifica il paziente con un riferimento a segreto
  (HMAC-SHA256) invece dello SHA-256 del codice fiscale, nel file, nel suo
  nome e nell'audit. Il segreto nasce al collegamento del kit; l'anno di
  nascita non esce più. Un kit già collegato riceve il segreto al primo
  invio, senza ricollegarlo; serve la versione del kit che legge il
  formato `v2`. La lettura delle impostazioni per chiave non restituisce
  il segreto
  ([ADR 0197](./docs/adr/0197-contesto-paziente-locale-per-agente.md)).
- Mini offre l'anteprima del cambio di stato di un controllo tramite lo
  stesso servizio di MCP. La conferma resta nel Web e l'agente non acquisisce
  permessi di scrittura
  ([#538](https://github.com/Wulfgardr/mediflow/pull/538)).
- L'attivazione Headless verifica le durate con l'orologio del rispettivo
  processo, evitando il rifiuto osservato su Windows per uno scarto tra
  Supervisor e Web. Restano invariati scadenza, uso singolo e revoca; lo
  smoke Windows conserva anche gli errori di avvio e pulizia
  ([#550](https://github.com/Wulfgardr/mediflow/pull/550),
  [#546](https://github.com/Wulfgardr/mediflow/pull/546)).

### Comportamenti dichiarati

- Sbloccata con la passphrase, la pagina ricaricata chiede di nuovo la
  passphrase: la chiave resta solo nella pagina aperta. Sbloccata con il PIN,
  la pagina ricaricata resta aperta finché la sessione è valida
  ([sicurezza](./SECURITY.md#chiavi-passphrase-e-recupero)).
- Dopo la cancellazione di un paziente, il ripristino di un backup portabile
  più vecchio si ferma se il backup contiene visite in arrivo che non si possono
  attribuire con certezza. Resta disponibile il recupero completo cifrato
  ([sicurezza](./SECURITY.md#cancellazione-del-paziente-ed-eliminazione-dei-dati)).
- Dal Web una sede si elimina o si svuota da Impostazioni → Ambulatori,
  menu «Azioni». Il dialogo mostra prima che cosa succede (quanti pazienti
  vanno nel Cestino, quanti restano nelle altre sedi) e chiede il PIN di
  conferma. Una sede con pazienti o reparti collegati non si elimina. Se nel
  frattempo i dati cambiano, il dialogo mostra il piano nuovo e chiede di
  confermare di nuovo
  ([ADR 0201](./docs/adr/0201-sedi-dal-web-comando-confermato.md)).

### Limiti dichiarati

- La chat collegata può leggere nelle note i nomi di chi non è in anagrafica.
  MediFlow lo indica in «Accesso assistente» prima della conferma
  ([ADR 0194](./docs/adr/0194-profilo-pseudonimizzato-per-la-chat-esterna.md)).

- Quando un modello esterno riceve il profilo con i segnaposto al posto dei
  nomi, MediFlow controlla che ogni segnaposto della risposta appartenga alla
  richiesta. Non controlla se il modello ha scambiato due persone con lo stesso
  ruolo. La risposta resta una proposta che il medico rilegge prima che entri
  in cartella ([ADR 0192](./docs/adr/0192-segnaposto-con-ruolo-e-date-relative.md)).
- Il programma locale che cerca i nomi nei testi prima dell’invio a un modello
  esterno non può usare la rete, ma può leggere i file dell’utente del computer.
- Il processo che gestisce l’accesso all’account ChatGPT usa una cartella e un
  ambiente propri, senza la gabbia del sistema operativo che isola gli altri
  processi. Si occupa solo di accesso, catalogo dei modelli e quote e non genera
  risposte. I primi due limiti si riprendono nel giro successivo
  ([WUL-905](https://linear.app/wulfgardr/issue/WUL-905)).
- Da questa versione la glicemia letta da un referto si registra su siero o
  plasma. Le glicemie dei referti già in archivio restano nella serie «sangue
  intero», anche nei grafici: MediFlow non riscrive i valori già salvati.
- Nella nuova scheda dai documenti una foto singola segue ancora il percorso
  precedente e non porta dati clinici; i dati arrivano dai PDF.
- La data di nascita scritta a mano o presa con un clic sul singolo campo
  della nuova scheda non viene confrontata con il codice fiscale.
- Documenti dal Fascicolo: MediFlow importa la cartella scaricata
  dall'estensione separata di Chrome e non parla con il portale SISS. Non sono
  verificati il registro degli accessi visibile al paziente, le condizioni
  d'uso del portale per lo scarico in blocco e la registrazione presso ARIA
  richiesta dal canale ufficiale
  ([ADR 0205](./docs/adr/0205-documenti-dal-fascicolo.md)).
- La registrazione della visita funziona solo su macOS, sui Mac con
  processore Apple ([ADR 0204](./docs/adr/0204-servizio-locale-della-voce.md)).
  Il programma della voce arriva con l'installazione. Il modello si installa
  dal launcher (pulsante sulla riga «Registrazione della visita» o
  `--installa-voce`) e dal Web (registratore e Impostazioni › Voce locale),
  con peso e provenienza dichiarati prima del download
  ([ADR 0208](./docs/adr/0208-modello-della-voce-da-launcher-e-web.md)).
  Alla prima visita mancano i farmaci del paziente che orientano il
  riconoscimento, quindi i nomi dei farmaci sono meno affidabili.
- In «Da decidere» i controlli sul farmaco corretto e sulla diagnosi già in
  scheda avvengono nella pagina sbloccata, perché il server riceve i valori
  cifrati. Una voce scartata non si riprende dall'interfaccia: il medico la
  inserisce a mano nella scheda
  ([ADR 0202](./docs/adr/0202-da-decidere-e-decisione-voce-per-voce.md)).
- Eliminare una sede dal Web richiede ora il ruolo di amministratore, come
  già lo svuotamento.
- Limite noto: la protezione di un campo che la sessione non riesce a
  leggere sta nel Web e nell'app, non nel server.

### Profilo paziente

- Con Lombardia attiva, **Prestazioni** confronta i pacchetti approvati con
  lo storico del paziente. Il medico vede perché una prestazione è proposta
  o esclusa, può cambiare il quesito e sceglie quali prescrivere. Un clic
  registra insieme le voci scelte e gli eventi di audit. Dopo una risposta
  persa può riprovare senza duplicare le prescrizioni.
  [Proposte in visita](https://github.com/Wulfgardr/mediflow/pull/1180)
- Nel Quadro una diagnosi o una sintesi di documento senza data resta
  esclusa dai cambiamenti recenti. Per le diagnosi, l’export FHIR riporta la data di
  registrazione e omette esordio e stato clinico. Una data di registrazione
  mancante o invalida ferma l’export. [Date cliniche e FHIR](https://github.com/Wulfgardr/mediflow/pull/1062)
- Sul Web la cancellazione di una prescrizione di prestazioni si ferma
  se nel frattempo una voce è cambiata. I risultati già collegati restano
  in cartella e l’audit registra ogni collegamento rimosso. [Prescrizioni e risultati](https://github.com/Wulfgardr/mediflow/pull/1063)
- Gli ingressi Web, API locale e client abbinati usano un comando interno
  normalizzato e un dispatch unico verso il writer Node esistente. Una stessa
  esecuzione riusa il proprio esito senza ripetere gli effetti; richieste HTTP
  distinte restano protette dal controllo di versione corrente. Non cambiano
  cifratura, audit, permessi o wire API; non si dichiara idempotenza durevole
  né una scrittura migrata a Rust
  ([ADR 0147](./docs/adr/0147-canonical-patient-profile-update-dispatch.md)).
- Un D-dimero senza l'indicazione FEU o DDU si registra come FEU e
  confluisce nel suo andamento; quello in DDU resta in una serie a parte.
  La glicata in mmol/mol si legge dai referti e ha una serie propria,
  distinta da quella in percentuale. I valori già registrati non vengono
  riscritti ([#1125](https://github.com/Wulfgardr/mediflow/pull/1125)).
- Nella Nuova scheda l'anagrafica proposta dai documenti trascinati indica
  accanto a ogni campo il file da cui viene. «Usa tutte le proposte» riempie i
  campi con un gesto e ogni campo resta modificabile. Se due documenti
  propongono valori diversi, o la data di nascita non corrisponde al codice
  fiscale proposto, il campo resta da decidere e la conferma si sblocca solo
  dopo la scelta del medico. Il gesto prende un dato solo da un documento che
  riporta lo stesso codice fiscale, oppure lo stesso cognome e nome; gli altri
  si prendono con un clic per campo. PIN e controllo dei duplicati restano come
  prima ([#1127](https://github.com/Wulfgardr/mediflow/pull/1127)).
- Con il modulo Lombardia, «Documenti dal Fascicolo» importa la cartella
  `FSE_<codice fiscale>` scaricata dall'estensione di Chrome: dalla scheda,
  dall'import Dossier, dalla Nuova scheda e dal filtro Documenti di «Da
  decidere». Se il codice fiscale della cartella è diverso da quello della
  scheda, MediFlow si ferma prima di leggere i file. Categoria e data vengono
  dal nome del file, i documenti già importati si saltano e il resto entra in
  revisione. Quando ogni file è in MediFlow, riletto identico, MediFlow
  propone di cancellare la cartella dai Download; i file li cancella il medico
  ([ADR 0205](./docs/adr/0205-documenti-dal-fascicolo.md)).
- Sul Mac, con il servizio della voce avviato dal launcher, **Registra la
  visita** nella testata della scheda apre la nuova voce con la registrazione
  in cima. Dopo pausa, ripresa e fine il testo attribuito a medico e paziente
  si rivede, con i suggerimenti sui farmaci del paziente, e **Porta nella
  nota** lo mette nel resoconto. Nella Nuova scheda **Registra la prima
  visita** e poi «Usa per la nuova scheda» trasformano il testo rivisto in un
  PDF da cui partono le proposte dell'anagrafica. Prima di questi gesti audio
  e testo restano in memoria
  ([ADR 0204](./docs/adr/0204-servizio-locale-della-voce.md),
  [#1134](https://github.com/Wulfgardr/mediflow/pull/1134)).

### Repertori

- In **Impostazioni → Repertori** il medico può cercare le prestazioni
  prescritte spesso insieme. Per ciascun gruppo vede quante prescrizioni
  e quanti pazienti lo sostengono, e può conservarlo, correggerlo o scartarlo.
  Le scelte si salvano nel repertorio personale.
  [Candidati dallo storico](https://github.com/Wulfgardr/mediflow/pull/1177)
- ICD-11: ricerca, verifica e salvataggio dei codici con il catalogo WHO MMS
  2026-01 in inglese incluso nell'applicazione, senza Docker, credenziali o
  rete ([#527](https://github.com/Wulfgardr/mediflow/pull/527)).
- AIFA: con il consenso alla rete MediFlow controlla al massimo una volta al
  giorno se esiste una nuova versione del catalogo; l'aggiornamento parte solo
  con **Aggiorna ora** e chiede conferma se il catalogo si riduce
  ([#525](https://github.com/Wulfgardr/mediflow/pull/525)).
- Protesica: fonti proprie, documenti originali conservati nell'archivio e
  provenienza riportata nella prescrizione; i documenti tornano con il backup
  completo ([#528](https://github.com/Wulfgardr/mediflow/pull/528)).

### Funzioni AI

- Ollama 0.40.4 e 0.40.5 sono ammessi esplicitamente per le funzioni locali;
  una versione non supportata viene indicata come tale, non come servizio
  irraggiungibile. Restano i controlli su località, modello e digest
  ([#524](https://github.com/Wulfgardr/mediflow/pull/524),
  [#548](https://github.com/Wulfgardr/mediflow/pull/548)).
- La verifica del modello locale a freddo attende fino a 60 secondi sull'host
  e 70 nella pagina, mantenendo annullamento e controllo della sessione,
  senza tentativi automatici
  ([#549](https://github.com/Wulfgardr/mediflow/pull/549)).
- L'accesso ChatGPT riconosce il piano `prolite` e aggiorna i vincoli del
  sistema Mac dopo la verifica prevista. Accesso e catalogo hanno prove
  reali. Il contratto comprende Quadro paziente, Smart Import e Sintesi
  documentale sul canale ChatGPT
  ([#540](https://github.com/Wulfgardr/mediflow/pull/540),
  [esiti e limiti](./docs/known-limitations.md#chatgpt-e-plugin-stato-delle-prove)).

### Client Apple

Le modifiche qui elencate riguardano l'app per iPhone e iPad e la
compatibilità con le app esistenti. Su Mac, Windows e Linux la 0.9.1 si usa
nel browser, avviata dal launcher
([ADR 0200](./docs/adr/0200-web-standard-launcher-e-ritiro-app-desktop.md),
[ADR 0207](./docs/adr/0207-solo-web-con-app-mobile.md)).

- L'app per iPhone e iPad adotta l'aspetto Punto d'inchiostro, come il Web.
- Accesso con passphrase v3 nei client abbinati, con derivazione locale e
  verifica della generazione dell'archivio. Il preflight corrente ammette
  gli account v3 solo negli archivi a utente unico; la qualifica delle app
  resta distinta dalla presenza del protocollo
  ([#539](https://github.com/Wulfgardr/mediflow/pull/539),
  [ADR 0143](./docs/adr/0143-strong-unlock-credential.md#client-apple-v3--16-ottobre-2026-wul-777)).
- iPhone e iPad includono le quattro viste AI e l'importazione di documenti
  multipli con esiti per file. L'elaborazione resta sull'host qualificato;
  le proposte richiedono revisione e le generazioni da mobile non sono
  ancora provate ([#541](https://github.com/Wulfgardr/mediflow/pull/541)).
- Importazione delle anagrafiche da CSV con anteprima, controllo dei
  duplicati e conferma esplicita. La rilettura finale aggiorna l'elenco senza
  ripetere gli invii ([#542](https://github.com/Wulfgardr/mediflow/pull/542),
  [#552](https://github.com/Wulfgardr/mediflow/pull/552)).
- Nuovi allegati dal compositore del diario, conservando testo, allegati
  precedenti ed esiti confermati. Il salvataggio della voce resta esplicito
  ([#543](https://github.com/Wulfgardr/mediflow/pull/543)).
- Comandi di rientro, elenchi annidati e citazioni multiblocco nell'editor
  ([#544](https://github.com/Wulfgardr/mediflow/pull/544)). Il rientro nella
  vista di lettura e l'arresto osservato aprendo Diario su iPad simulato
  restano seguiti nella [PR #553](https://github.com/Wulfgardr/mediflow/pull/553),
  ancora aperta in attesa della prova UI della correzione.
- Il messaggio AI iniziale resta visibile finché non parte un'operazione;
  l'avviso di contesto cambiato segue solo un'attività o una proposta
  ([#547](https://github.com/Wulfgardr/mediflow/pull/547)).
- Le app Apple 0.9.0 già installate cambiano lo stato di una prescrizione
  specialistica e poi di ogni voce a parte. Il server sposta ora le voci
  nello stato della prescrizione nella stessa transazione, con un motivo
  proprio in audit, e accetta senza effetti la chiamata successiva sulla voce
  già spostata. Una voce annullata a parte resta com'è e l'app mostra un
  conflitto da ricaricare; prescrizione e altre voci restano allineate anche
  se l'app si ferma a metà.

### Interfaccia

- Nella scheda Web, **Stabile**, **Cambiato** e **Contesto** raccolgono
  i problemi e le terapie, le variazioni dall’ultima visita e i dati da
  consultare. Ogni zona ha un fondo opaco. A larghezza ridotta, Cambiato
  viene per primo. Una bozza si riapre con **Torna alla bozza**. [Scheda Web](https://github.com/Wulfgardr/mediflow/pull/1059)
- Da **Tutto il diario** il medico può rettificare una voce e rileggerne le
  versioni precedenti nello **Storico delle rettifiche**. Il backup comprende
  lo storico cifrato. [Rettifiche del diario](https://github.com/Wulfgardr/mediflow/pull/1064)
- Azioni e colonne di Pazienti e Repertori si adattano allo spazio; i comandi
  mobile sono nel menu Altro. La revisione del ragionamento terapeutico usa
  la composizione Punto d'inchiostro sul Web, con fonti leggibili e
  identificativi consultabili
  ([#535](https://github.com/Wulfgardr/mediflow/pull/535)).
- Nelle pagine secondarie (Nuova scheda, Importa elenco, Dossier, Modifica
  dati, Scale, Scale del paziente e Analisi) il ritorno è il percorso in
  alto, come nella vista paziente, al posto del «Torna a…» sopra il titolo
  ([#1132](https://github.com/Wulfgardr/mediflow/pull/1132)).

### Correzioni

- Con la stessa terapia aperta in due schede, il riquadro di conferma dice
  quando l'altra scheda ha avviato una richiesta più recente.
- Il ripristino da un backup portabile corrisponde al piano confermato anche
  per una scheda senza date.
- Dopo un ripristino portabile, gli aggiornamenti successivi riconoscono come
  locali le voci scritte su questo computer.
- Le voci di una scheda nel Cestino non compaiono più negli elenchi del Web e
  dell'app, Diario generale compreso.
- Le prescrizioni protesiche e di prestazioni scritte da iPhone e iPad si
  salvano e si rileggono come quelle scritte dal Web.
- Nel diario dell'app un autore non leggibile non compare più: la voce resta
  senza autore, come sul Web.
- Salvare una scheda con un campo non leggibile lascia quel campo com'era.
- Nell'app, modificare una voce con un campo non leggibile lascia quel campo
  com'era; a schermo compare «Dato protetto».
- Applicare un dato dal Dossier aggiunge la voce senza cambiare le altre
  diagnosi della scheda o una lista non leggibile.
- Una scheda con una lista non leggibile si apre e mostra la lista come non
  leggibile. Lo stesso vale per la visita depositata da un agente.
- Quando un campo non è leggibile, Web e app lo dicono in italiano al posto
  di un messaggio tecnico in inglese.

### Sviluppo assistito

- README, crediti e [pagina sullo sviluppo assistito](./docs/development-usage.md)
  spiegano chi fa che cosa: intento, pianificazione, architettura, prove e merge
  restano all'autore, la scrittura del codice agli agenti. Pubblicati i principi
  dell'autore. Il nuovo modello di PR chiede prove, limiti, fonti esterne e
  modello e strumento usati; CONTRIBUTING applica le stesse regole a chi
  contribuisce con un agente. Un test della CI impedisce che questi elementi
  spariscano.

### Manutenzione

- Il riepilogo paziente usa solo i campi necessari ed evita tre copie superflue
  delle liste. Rimossi parser, test ed esempio del comparator cloud storico,
  senza utilizzatori ([WUL-781](https://linear.app/wulfgardr/issue/WUL-781)).
- Le sintesi della scheda paziente riusano le letture di terapie e osservazioni;
  gli elenchi documenti trasferiscono i metadati e l’originale viene letto quando lo apri.
  Il pannello delle misure richiede soltanto le osservazioni del paziente aperto.
  Cambio documento, aggiornamento dell’elenco e blocco della sessione ritirano
  la consultazione precedente; caricamento ed errore permettono chiusura e riprova
  ([WUL-780](https://linear.app/wulfgardr/issue/WUL-780)).
- Rimossi `framer-motion`, l’SDK `openai` e due dipendenze transitive senza
  consumatori, oltre al vecchio hook degli avvisi mai collegato all’interfaccia.
  Il trasporto OpenAI corrente usa il collegamento HTTP già presente
  ([WUL-779](https://linear.app/wulfgardr/issue/WUL-779)).
- Rimossi codice inutilizzato e materiale storico superato. I collegamenti
  storici rimandano al tag `v0.9.0`
  ([#531](https://github.com/Wulfgardr/mediflow/pull/531)).
- Ritirati i backend documentali senza chiamanti runtime e i wrapper legacy
  della sintesi; le regressioni ancora pertinenti verificano i percorsi
  attivi. Le anteprime Fabric restano proposte da rivedere
  ([#533](https://github.com/Wulfgardr/mediflow/pull/533)).
- Rimossi marcatori di processo dai commenti e il parser Ollama pull senza
  consumatori, conservando contratti, controlli e sorgenti fissati tramite
  hash ([#534](https://github.com/Wulfgardr/mediflow/pull/534)).
- Pagine introduttive più concise e prove ordinate per piattaforma, con
  esiti AI e limiti distinti dalle funzioni presenti nei sorgenti
  ([#536](https://github.com/Wulfgardr/mediflow/pull/536),
  [#545](https://github.com/Wulfgardr/mediflow/pull/545),
  [#551](https://github.com/Wulfgardr/mediflow/pull/551)).
- [Riflessione sulle prestazioni](https://github.com/Wulfgardr/mediflow/blob/4c7f140ff1becd9066ff45fabdf1862bcd14fd9c/docs/analysis/2026-10-15-riflessione-prestazioni.md)
  della 0.9.0, con le misure da cui partire
  ([#526](https://github.com/Wulfgardr/mediflow/pull/526)).

## [0.9.0] - 2026-10-15

La 0.9.0 consolida salvataggio, accesso e recupero dell'archivio.
Le [note della release](https://github.com/Wulfgardr/mediflow/releases/tag/v0.9.0)
riportano funzioni, limiti e verifiche.

- Diario, terapie, misure, prescrizioni e schede si salvano in un'unica
  transazione insieme al registro delle modifiche (audit).
- Se due sessioni modificano la stessa voce, la seconda non sovrascrive in
  silenzio.
- La passphrase apre l'archivio; il PIN resta per confermare le operazioni
  delicate.
- Il backup cifrato contiene l'intero archivio, si verifica dall'interfaccia e
  si ripristina in modo atomico.
- All'avvio MediFlow verifica che il server corrisponda alla revisione del codice.
- Su un computer nuovo l'archivio si prepara da solo.

Codice sorgente per Web locale e Headless con Node 24, provato su macOS
Apple Silicon, Windows 11 ARM con Node x64 emulato e Omarchy/Arch ARM su
Parallels. L'avvio verificato richiede un checkout Git pulito del tag
`v0.9.0`; ZIP e TAR.GZ privi di `.git` non sono profili di avvio qualificati.
App native e installer firmati non sono inclusi.

Le funzioni AI sono facoltative e producono proposte da rivedere; i servizi
esterni sono spenti per impostazione predefinita. Le prove su dati sintetici
e la pubblicazione dei sorgenti non autorizzano l'uso clinico.
Due cause di instabilità dei test sono in quarantena fino al 23 ottobre
2026 alle 00:00 UTC: i test continuano a essere eseguiti e le cause restano
irrisolte.

## [0.8.6] - 2026-09-07

The feature-complete decision at `c320694c3` remains historical. Independent
addenda close the native PIN source-contract defect (`cefa5c78`) and verify
the attachment-budget fix (`be923328`, integrated at `11a42f68`). No reportable
finding remains in the reviewed source. This entry describes the source scope;
the GitHub Release records the final CI, merge, tag and source-package identity.
[Release verification](https://github.com/Wulfgardr/mediflow/blob/4c7f140ff1becd9066ff45fabdf1862bcd14fd9c/docs/analysis/2026-09-07-086-release-verification.md)
records exact sources, receipt hashes and limits. The final local unit run on
`9be09c583` passed 3267 tests with one expected skip and no failures. Earlier
failures and the separate 13/13 run remain historical evidence.
Production signing/entitlements remain unverified. ThisDeviceOnly applies to
new cache-key insertion, not the paired token. Operator-to-ambulatory RBAC is
an explicit ADR 0036 non-goal, not an unfixed security finding.
Targeted iPhone–Mac/Home Base UI interoperability remains a **DEFERRED VALIDATION
ITEM / POST-RELEASE VERIFICATION GATE**; no fully validated cross-platform or
production-signed installer claim is made.

- The ordinary web UI uses top navigation by default and offers sidebar navigation in Appearance. Patient records open with one click; sections, clinical entry, typography and sliders use the refined layout.
- Apple patient workspaces show one clinical section at a time, preserve drafts during document consultation and keep finalized Mac transcripts separate until explicitly reviewed. The rich-text editor supports selected inline styles and local undo; saves protect pending drafts, and conflicts require explicit review before another write.
- Native lock and current-session expiry clear clinical presentation immediately and prevent stale reads from publishing into the next session. The encrypted offline cache remains limited to the patient list and last profile, with no offline write queue.
- Native operator login and logout use their own session channel. Web access recovery waits for the lock receipt before accepting a new PIN; application lock remains immediate.
- A first visit to an empty standalone runtime initializes storage and creates the default ambulatory through ordinary setup. Windows and Linux runtime, UI and headless evidence is recorded separately from Apple simulator and paired-client evidence.
- WHO Search uses an opt-in local sidecar with bounded results, canonical URI provenance and audit receipts. Deployment artifacts and licensing remain to be configured; no live WHO installation is claimed.

- Document extraction exposes AnyDoc/Apple Vision provenance and supports cancelling the wait, discarding late responses and retrying after errors.
- Settings distinguish function configuration from observed execution, WHO live responses from cache, and configured Homebase from a probed connection.
- A host-only Ollama command inspects, admits, recovers or revokes the provider after explicit confirmation. Local attestation additionally accepts the verified 0.33.3 release; other unqualified versions remain denied.
- Work-profile onboarding offers a local recommendation, manual choice, persisted preview, resume and rollback; no AI host or external account is required.
- Synthetic access checks cover login, application lock, logout and administrative recovery. Code and regulatory inventories record evidence and remaining decisions.
- The simulator builder uses the existing Xcode project and installs only on explicit request; the paired smoke no longer calls a retired builder.
- FHIR export retains the DTO generation timestamp. Coverage tests document existing FHIR/PDF exclusions without claiming a complete data-subject export.
- [Integrated local closeout](https://github.com/Wulfgardr/mediflow/blob/4c7f140ff1becd9066ff45fabdf1862bcd14fd9c/docs/analysis/2026-09-06-086-integrated-closeout.md) records checks, integration corrections and remaining WHO provisioning, regulatory and distribution boundaries.

## [0.8.5] - 2026-09-03

> This entry describes the source scope of patch `0.8.5`. CI evidence,
> signing, tag, and GitHub Release belong to the promotion closeout and are not
> implied by the content of this changelog alone.

### Post-review candidate corrections (2026-09-05)

- Patient editor keeps initial versions, preserves concurrent additions and resumes only unconfirmed operations. Checkup writes require an available parent in the atomic CAS predicate.
- Web/native scales distinguish unanswered fields from explicit zero; POMA28 is versioned and historical values are retained.
- Native FHIR DTO carries lifecycle fields; FHIRv2 parity remains separate debt.
- ATHENA runner configuration is passed only to the Web child. Analytics counts distinct patients per existing diagnosis key.
- Fabric/context and operational review links filter patient tombstones while retaining historical link rows.
- README and documentation offer progressive entry points; [candidate readiness](https://github.com/Wulfgardr/mediflow/blob/4c7f140ff1becd9066ff45fabdf1862bcd14fd9c/docs/release-085-readiness.md) records verified scope and open Apple/distribution gates.

### Review-only Intelligence Fabric

- `AI Patient Insight`, Smart Import, Document Synthesis, and Treatment Reasoning
  use distinct Fabric entrypoints and production roots.
- The four paths have disposition `proposal_only`. The UIs show
  receipt, provenance, and currentness; no preview applies clinical data.
- The machine-readable crosswalk
  `docs/capability-mapping/fabric-generative-runtime-crosswalk.v1.json` links
  capability, entrypoint, production root, route, wire evidence, and UI. A
  dedicated guard checks for drift.
- The historical receipt `fabric-product-crosswalk-receipt.v1.json` remains
  immutable with status `candidate_not_integrated`. It is not relabeled as
  evidence of the current runtime.

### Local attachment extraction

- AnyDoc remains the first automatic local pass for supported formats.
  Markdown conversion is bounded, uses no network, and is not OCR.
- For supported PDFs, current-source composition materializes and
  renders only `needsOcr` pages, uses local Apple Vision without network,
  and recomposes the result in the original order.
- DeepSeek-OCR 2/CUDA, qualification benchmarks, and universal readiness have
  status `OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING`. Encrypted or disallowed input,
  direct images, and an unavailable local engine fail closed; legacy OCR routes
  remain terminal `410`.

### Headless, MCP, and Mini

- The portable Node Supervisor starts standalone Web and MCP as distinct child
  processes authenticated over inherited IPC, with no listener or direct
  database imports.
- MCP `stdio` exposes the catalog, terminology search, reads of the selected
  patient's Open Loops, a `proposal_only` follow-up proposal, and a bounded
  read-only semantic query. Mini retains the typed catalog and CLI foundation,
  but has no production binding to the Supervisor and fails closed without a
  parent AIP.
- The Supervisor owns context, leases, revocation, and audit. Adapters do not
  accept caller-supplied authority; the standalone terminal smoke on the final
  tree, installer, onboarding, and operation on external hosts remain evidence
  separate from the `0.8.5` source content.
- F10 exposes only the `pending -> completed|cancelled` preview through MCP.
  The trusted Web UI rereads the resource and requires an active medical role,
  step-up, and a specific gesture before the commit with CAS, idempotency,
  audit, and receipt. Proof and commit are not delegated to the agent.
- The semantic planner is connected to the Supervisor as a bounded read-only
  path. It composes at most two allowlisted operations, with no free SQL or
  writes.
- On macOS 26 or later, the shell integrates Apple on-device Italian capture
  and transcription, with explicit consent, audio bounded to RAM only, and
  transfer to the draft after review. It does not run automatic clinical
  writers; real-microphone smoke and clinical validation remain outside the
  `0.8.5` claim.

### Providers and scope

- Ollama and ATHENA/MLX are capability-specific local providers. ATHENA/MLX is
  allowed only for Treatment Reasoning; no provider is a generic fallback.
- The ATHENA runtime accepts a pre-provisioned offline MLX runner through
  `MEDIFLOW_ATHENA_MLX_GENERATE_BIN`, as an absolute host-owned executable
  path. It requires a runner and local model already present; it does not
  declare universal readiness.
- Runner support (`2574cf5fc`) passed TDD 6/6, typecheck, and ESLint. A
  synthetic smoke on the production path with a local BF16 model completed in
  10.6 seconds, with 64 tokens and 211 characters, without recording the raw
  output. This is a single observation, not a benchmark or clinical evidence.
- The provider v2 contract, secret broker, official HTTPS adapters, and
  review-only administrative OpenAI/Anthropic probe are integrated. The route
  is admin-only, requires explicit intent, and remains `default OFF`, with
  host opt-in and explicit egress/retention policies.
- The evidence uses fake transport. The tree contains no credentials and does
  not prove live network, account, retention, or cloud runtime readiness.
- AI invocation from paired clients remains out of scope.
- The guided Fabric selector detects compatible profiles for five capabilities,
  runs a synthetic smoke, and activates a host-owned binding with CAS and
  rollback.

### F6/F7 scope outcomes

- **F6: integrated local fallback**: AnyDoc remains the first pass; only
  `needsOcr` PDF pages may use local Apple Vision with current-source
  recomposition. DeepSeek-OCR 2/CUDA, qualification benchmarks, and universal
  readiness have status `OUT_OF_SCOPE_FOR_0.8.5_NON_BLOCKING`.
- **F7: `INTEGRATED / DEFAULT_OFF`**: the provider v2 contract, secret broker,
  official adapters, and review-only administrative probe are present. No
  credential or live-network evidence belongs to the `0.8.5` scope.

### Other changes

- The gallery uses a real capture of the current macOS app with synthetic
  fixtures and does not present the previous Apple shell as the current state.
- The token dashboard states the period and environment of local CodexBar
  aggregates.
- Apple demo mode treats the synthetic dataset as a UI fixture. Document
  upload no longer shows a false paired-session error.

## [0.8.2] - 2026-08-11

> Questa voce descrive la release sorgente `0.8.2`. Non dichiara una
> pubblicazione App Store, una certificazione o conformità completa.

### Sicurezza e privacy

- Le proposte AI non possono scrivere dati clinici senza revisione umana
  esplicita. Il gate copre il percorso applicativo e i relativi test.
- La UI locale invia gli header HTTP di sicurezza previsti dal progetto.
- Le route API non restituiscono il messaggio grezzo di un'eccezione.
- Il guard degli errori riconosce cast, optional chaining e assegnazioni che
  restano visibili dopo un blocco `catch`.
- Nessun nuovo cloud, egress, segreto o dato clinico reale entra nella release.

### Affidabilità dei contratti

- Ogni tabella dello schema deve avere un writer autorizzato oppure
  un'eccezione documentata.
- La classificazione delle prescrizioni usa il confine reale del codice.
  La release rimuove una coda morta e rende il contratto verificabile.
- Il controllo OpenAPI confronta anche le proprietà annidate.
- Tre guard prima scollegati sono ora eseguiti dalla CI.
- I guard di release rilevano anche prove live non valide e permessi troppo
  ampi.

### Interfaccia e coerenza Apple

- Il segnale «Zona Pericolo» rispetta il contrasto previsto nel tema grafite.
- Il controllo MLX usa il registry corrente e non un pinning rimosso.
- La fixture Apple del runtime AI usa lo stesso contratto dell'host.
- Il workflow Apple decide i job dai file modificati. I job required possono
  terminare senza saltare l'intero workflow.
- La gamba iPad esegue quattro contratti UI su iPadOS 27. Il push verificato su
  `main` registra 4 test passati, nessun fallimento e nessuno skip.
- Il selettore dei simulatori conserva correttamente le chiavi Python anche
  dentro lo script shell del workflow.

### Provenienza e verifica

- Le PR 163-175 includono almeno un commit con attribuzione Claude.
- Codex ha corretto i due finding finali sui guard WUL-547 e WUL-544.
- Codex ha corretto e verificato il selettore simulatori nella PR 176.
- DeepSeek V4 Flash ha restituito una review JSON valida e pulita sui due
  commit finali.
- Codex Sol ha verificato il codice reale e i test focalizzati.

### Migrazioni

- La release non introduce migrazioni del database.
- Il runtime Node supportato resta `24.x`.
- Le versioni web e Apple sono allineate a `0.8.2` nei metadati di build.

### Limiti dichiarati

- La compatibilità tra un client Apple aggiornato e un host precedente resta
  aperta in WUL-546.
- I token non sono attribuibili alla sola MediFlow o alla sola release.
- La suite iPhone passa con quattro skip previsti: sono i contratti eseguiti
  separatamente dalla gamba iPad.

## [0.8.1] - 2026-08-07

> Questa voce descrive la release sorgente `0.8.1`. Non dichiara una
> pubblicazione App Store, una certificazione o conformità completa.
> Nessun contenuto nativo Apple è stato compilato in questa release: vedi
> "Limiti dichiarati" in fondo.

### Impostazioni

- **Modifica**: la Intelligence Fabric ha una superficie utente.
  `/settings/ai/fabric` ("Capacità e connessioni") mostra il registro delle 16
  capability, le 4 sedi di esecuzione con lo stato osservato, e i profili di
  uscita dei dati. `/settings/ai` reindirizza qui invece che ai modelli.
  **Stato**: integrata; contratto, stato e osservabilità esistevano dal
  contratto Fabric (ADR 0089) ma nessuna superficie li consumava.
  Copertura: test unitario sui mapping esaustivi e spec E2E dedicata.
  **Limite**: è un registro in **sola lettura**. Non muta nulla: gli
  interruttori restano in "Funzioni cliniche", che resta l'unica superficie di
  scrittura. Gli stati runtime `egressGateOpen=true`, 401 e errore di rete
  sono implementati e verificati dal type system, ma non iniettati nella spec
  E2E.
- **Modifica**: l'architettura dell'informazione delle impostazioni dice cosa
  contiene. I gruppi diventano "Dati e sicurezza", "Intelligenza locale" e
  "Sistema"; "Funzioni e Sicurezza" diventa "Funzioni cliniche".
  **Stato**: integrata, con verifica automatica che ogni voce di navigazione
  corrisponda a una route realmente presente nel repository.
  **Limite**: nessun cambiamento di comportamento; è una riorganizzazione di
  etichette e di collocazione.
- **Modifica**: "Governance e rollout" (`/settings/ai/governance`) si separa da
  "Funzioni cliniche", che teneva insieme quattro argomenti distinti.
  **Stato**: integrata; i due pannelli spostati non dipendono dal controller
  condiviso delle impostazioni AI, quindi lo scorporo non divide alcuno stato.
  **Limite**: le spec E2E che raggiungevano i pannelli sono state ripuntate
  alla nuova route.

### Scheda clinica

- **Modifica**: il blocco "Attenzione" ha per soggetto il fatto clinico. Le
  attese di risultato sono raggruppate per prescrizione, il nome dell'esame è
  in evidenza, il ritardo è in Registro, e ogni riga è per intero il controllo
  con un bersaglio da 44px. Una sola azione esplicita per gruppo.
  **Stato**: integrata. Il dominio (`deriveOpenLoops`) restituisce i gruppi:
  la lingua vive nel componente, il dominio porta i fatti.
  **Limite**: il percorso "+N altri esami" oltre le sei righe riusa il
  precedente del Foglio sinottico ma non è verificato con più di sei righe.
  Nessuna scrittura automatica: la lista si accorcia man mano che il medico
  inserisce i risultati.
- **Modifica**: le azioni che hanno per oggetto il paziente escono dal blocco
  "Attenzione". "Nuova voce" sale nella testata sticky; modifica, export FHIR,
  condivisione FHIR e Report PDF vanno in un menu "Azioni".
  **Stato**: integrata. La spec del capability gate FHIR è stata aggiornata
  nella stessa modifica perché apra il menu prima di verificare: senza questo,
  il test sarebbe passato per il motivo sbagliato.
  **Limite**: la condivisione reale via Web Share di Safari e l'attivazione del
  download PDF non sono verificate end-to-end; è verificato il gate.
- **Modifica**: rimossa la tinta calda del blocco "Attenzione".
  **Stato**: integrata e misurata. Il fondo computato di `.attentionBand` passa
  da `rgb(247,246,246)` (caldo) a trasparente; la banda resta distinguibile per
  testata, spaziatura e il bordo già presente.
  **Limite**: era un token **di segnale** (`--lume-signal-warning`) usato come
  tinta di superficie su un pannello grande: un errore di categoria, non un
  valore fuori posto. Non è stato introdotto un token di superficie sostitutivo:
  quello avrebbe riprodotto lo stesso errore a livello di token.

### Coerenza multipiattaforma

- **Modifica**: la matrice di parity Apple registra le due superfici nuove e
  corregge la riga su `/settings/ai`, che non è più un semplice redirect.
  **Stato**: integrata; le nuove superfici sono classificate `host-only`.
  **Limite**: il registro Fabric descrive il calcolo **dell'host**. Un client
  Apple che lo mostrasse riporterebbe lo stato di una macchina che non è la
  sua: è una differenza architetturale voluta (ADR 0076), non un gap da
  colmare.

### Limiti dichiarati della release

- **Nessun contenuto nativo Apple è stato compilato o testato per questa
  release storica.** La toolchain
  Xcode non è disponibile sulla postazione (`xcode-select -p` punta a
  CommandLineTools). Restano quindi non verificati i 4 file `native/` mergiati
  con la terminology parity. Il lavoro dipendente da Xcode è tracciato come
  backlog esplicito, bloccato dall'issue cappello sulla toolchain.
- La CI ha eseguito su questa release quattro workflow su sei: `Web Core`,
  `Repository Guards`, `E2E (Playwright)` e `Cross-platform (Win/Linux/macOS)`,
  tutti verdi. `Apple Native` e `Core tri-OS gate` **non sono stati attivati**,
  perché la release non tocca alcun file sotto `native/` e i filtri di percorso
  non li hanno innescati. Il verde di questa release non è quindi un'evidenza
  sul contenuto nativo: l'ultima esecuzione reale di `Apple Native`, sul commit
  precedente, è `failure`.
- Un censimento del debito cromatico e tipografico del runtime web ha contato
  848 occorrenze che bypassano i token del sistema visivo. Questa release ne
  chiude una parte nelle impostazioni; il resto è un programma di migrazione,
  non una rifinitura, e il censimento non dichiara i propri limiti di
  completezza: va trattato come pista, non come inventario verificato.

## [0.8.0] - 2026-07-29

> Questa voce descrive la release sorgente `0.8.0`. Non dichiara una
> pubblicazione App Store, una certificazione o conformità completa.

### Uso del prodotto

#### Revisione degli output AI

- **Modifica**: Patient Insight, Smart Import e sintesi documentale accettano
  solo contenitori JSON (`envelope`) compatibili con il contratto dell'attività
  richiesta.
  **Stato**: integrata in `main` con la PR #139.
  **Limite**: il controllo del modello esterno resta
  `BLOCKED_EXTERNAL_MODEL`; non è un risultato `PASS`.
- **Modifica**: i contenitori ambigui, multipli, incompleti o con chiavi
  riservate duplicate vengono rifiutati.
  **Stato**: integrata e coperta da test deterministici e casi avversari.
  **Limite**: la verifica non sostituisce la validazione di un modello in
  esecuzione.
- **Modifica**: le diagnosi estratte dai documenti restano materiale di
  revisione.
  **Stato**: la scrittura automatica nella scheda è rimossa.
  **Limite**: una futura applicazione richiede un contratto e una conferma
  espliciti.

### Esecuzione e manutenzione

#### Dipendenze e pacchetto autonomo

- **Modifica**: Next.js, Sharp e PostCSS usano le versioni fissate dal
  file `package-lock.json`.
  **Stato**: integrata in `main` con la PR #138.
  **Limite**: l'audit live del 29 luglio 2026 rileva 21 rilievi esclusivamente
  nel tooling di sviluppo: 1 low, 5 moderate e 15 high. Il controllo delle sole
  dipendenze di produzione non rileva vulnerabilità. Una remediation che
  forza dipendenze fuori dai range dichiarati è stata rifiutata; serve un
  packet separato con installazione strict-peer e regressione completa.
- **Modifica**: il controllo del pacchetto autonomo (`standalone`) convalida
  gli artefatti nativi Sharp caricati. Rifiuta collegamenti simbolici o
  ripieghi che si risolvono fuori dal pacchetto.
  **Stato**: integrata e verificata su macOS, Linux e Windows.
  **Limite**: il controllo copre i pacchetti dichiarati da
  `package-lock.json`.

#### Pulizia del codice AI

- **Modifica**: il parser di file non usato è stato rimosso dopo la verifica
  dei riferimenti di importazione.
  **Stato**: integrata con la PR #139.
  **Limite**: l'endpoint MLX mantiene il confine di autenticazione esistente.

### Interfacce e contratti locali

- **Modifica**: le superfici web e Apple ricevono correzioni di layout,
  accessibilità automatica, navigazione e contratti wire per i flussi
  dichiarati.
  **Stato**: incluse nella release sorgente con fixture sintetiche e test
  mirati sullo stesso tree.
  **Evidenza**: iPhone 2/2 e iPad 7/7 su simulatori iOS 27; macOS con build,
  Cmd-R contestuale, VoiceOver manuale, tastiera, click-map e resize; localhost
  78/78, viewport 320/390/768/1440 e zoom browser reale 200%/400%.
  **Limite**: non dichiarano parity completa o conformità accessibilità.
  VoiceOver reale su iPhone e iPad non è provato perché l'API pubblica della
  beta Xcode 27 non ha raggiunto uno stato terminale nel simulatore. La deroga
  vale solo per la release sorgente GitHub 0.8.
- **Modifica**: gli identifier delle tab compatte iPhone sono collegati ai
  controlli UIKit pubblici e verificati con uno XCUITest atomico.
  **Stato**: iPhone 2/2 e iPad 7/7.
  **Limite**: è un workaround specifico della disponibilità iOS 27; una nuova
  seed Xcode può richiedere una riverifica.
- **Modifica**: Cmd-R su macOS aggiorna la superficie che possiede il focus,
  con fallback dichiarato e stato disabilitato coerente.
  **Stato**: probe contestuale PASS su Agenda e Analytics.
- **Modifica**: Evidence Stack usa lo stato vuoto
  `Nessuna sintesi disponibile.`.
  **Stato**: fallback verificato sul runtime localhost.
  **Limite**: OCR e curation documentale restano funzioni host secondo ADR
  0076.
- **Modifica**: i metadati app Apple e il progetto Xcode dichiarano la versione
  `0.8.0`.
  **Stato**: `CFBundleShortVersionString` e `MARKETING_VERSION` allineati;
  `CURRENT_PROJECT_VERSION` resta `1`.
- **Modifica**: l'export FHIR mantiene un perimetro locale e manuale. La
  condivisione resta soggetta alle capability della piattaforma.
  **Stato**: il contratto v0 resta documentato in ADR 0081.
  **Limite**: non dimostra conformità FSE o acquisizione da sistemi terzi.

### Confini non consegnati

- Codex Operator personale resta escluso. Richiede un nuovo piano di lavoro
  senza invio di testo clinico, con autenticazione e pacchetto verificati.
- Ollama resta l'unico fornitore AI operativo. I plug-in locali, LAN o cloud
  non sono consegnati.
- Il controllo dell'invio esterno resta chiuso. Una futura attivazione richiede
  regole organizzative, scelta esplicita, minimizzazione, controlli verificati,
  registrazione e ripiego locale.
- Il cloud può offrire capacità o tempi di elaborazione diversi. Non è un
  requisito e non implica una promessa clinica.
- La release non dichiara parity UI completa. La matrice parity canonica e i
  gate assistivi restano le fonti per i limiti delle superfici.
- Intelligence Fabric è una direzione post-0.8. Provider esterni, routing tra
  venue e automazione graduata non sono funzioni complete della release.

### Sviluppo assistito

Il perimetro comprende il lavoro che ha portato alle PR #138 e #139 e il
relativo consolidamento. Non comprende la verifica UI, le prove di capacità o
altri filoni senza modifiche promosse.

| Fornitore (provider) e modello | Flusso (lane) | Ruolo o operazione | Token misurati | Fonte del conteggio |
| --- | --- | --- | --- | --- |
| OpenAI `gpt-5.6-terra/high` | Responsabile del programma | Inventario, controlli e consolidamento iniziale | 51.253.005 | `token_count`, record Codex del programma |
| OpenAI `gpt-5.6-sol/max` | Responsabile del programma | Decisioni, integrazione, promozione e documentazione | 37.508.514 | `token_count`, record Codex del programma |
| OpenAI `gpt-5.6-sol/max` | Verifiche indipendenti | Casi avversari, modifiche e controlli di confine | 112.514.880 | `token_count`, 11 sessioni figlie |
| OpenAI `gpt-5.6-sol` (modalità Ultra; livello non registrato) | Revisione in sola lettura | Contratti AI, Codex Operator e selezione dei candidati | 19.106.786 | `token_count`, 3 sessioni figlie |
| OpenAI `gpt-5.6-terra/high` | Verifica ordinaria | Controlli deterministici e supporto alla candidata | 3.340.670 | `token_count`, 1 sessione figlia |
| Anthropic `claude-fable-5` | Coordinamento precedente | Strategia, impronta del candidato e acquisizione dei report A e B | 3.687.032 | Artefatto di provenienza del 22 luglio |
| Anthropic `claude-opus-4-8` | Sintesi precedente | Sintesi dopo il ripiego automatico del fornitore | 319.743 | Artefatto di provenienza del 22 luglio |
| OpenAI `gpt-5.6-terra/high` | Report A | Analisi dei flussi | 217.090 | Artefatto di provenienza del 22 luglio |
| OpenAI `gpt-5.6-sol/high` | Report B | Analisi del nucleo contrattuale | 299.822 | Artefatto di provenienza del 22 luglio |
| OpenAI `gpt-5.6-sol/high` | Report C | Analisi delle integrazioni e dell'esecuzione | 579.240 | Artefatto di provenienza del 22 luglio |
| Anthropic `claude-opus-4-8/max` | Revisione a riga di comando | Critica avversaria dei contratti AI in sola lettura | 68.978 | Campo `usage` del risultato CLI |

Il record Codex comprende 16 sessioni collegate. La fotografia è stata acquisita
il 24 luglio 2026 alle 12:00 CEST e misura 223.723.855 token totali. Il contatore
include ingresso e uscita; i token letti dalla memoria cache sono una parte
dell'ingresso.

L'artefatto del 22 luglio riporta i cinque valori indicati, ma non documenta la
formula di somma o l'esclusività contabile. Per questo motivo tali valori non
formano un totale aggregato.

## [0.7.3] - 2026-07-13

> Nota release: la `0.7.3` consolida la linea local-first con un'adozione
> progressiva di Lume, uno stack AI locale più modulare e nuovi gate sui claim
> pubblici. La migrazione Lume completa e il verbale manuale P6 sul Mac
> sbloccato restano fuori da questa release.

### Aggiunto

- **Lume, adozione progressiva**: ADR 0078 `Accepted`, token condivisi e prime
  superfici web su cockpit, workspace clinico e lock screen; sul client nativo
  è presente la card clinica opaca. Settings, componenti interni e QA manuale
  completa restano aperti.
- **Stack AI locale modulare**: `OllamaAdapter`, `AIService`, contratti di task
  e router documentale `shadow` preparano provider e control-flow separati.
  Ollama resta l'unico provider operativo e il gate egress resta chiuso in
  attesa della redaction lane.
- **Claims guard pubblico**: controllo automatico di README, documentazione,
  UI, client nativo, asset OSS e white paper contro claim non dimostrati su AI,
  FHIR, GDPR, cifratura, cloud e integrazioni regionali.
- **Tooling P6 ripetibile**: bundle, fixture sintetiche, probe di accessibilità
  e runbook per la verifica packaged. Il verbale manuale sul Mac sbloccato
  resta governato da `WUL-481` e non è sostituito dai test sintetici.

### Migliorato

- **Affidabilità locale**: hardening di backup, cifratura, rollback delle
  transazioni, ricerca farmaci, campi nativi bloccati, dipendenze di produzione
  e runtime PM2, con test di regressione dedicati.
- **Flussi review-first**: il control-flow documentale può evitare il modello
  solo per casi eleggibili ad alta confidenza; attese e salvataggi clinici
  restano espliciti e revisionabili.
- **White paper**: nuova direzione Lume opaca, copy riallineato allo stato reale
  e metadata aggiornati alla linea `0.7.3`.
- **Topologia repository**: `Wulfgardr/mediflow` pubblica è l'unica fonte
  operativa per sviluppo, issue, branch, tag e release.

### Confini

- Lume è parzialmente implementato: nessun claim di parity UI completa.
- FHIR resta una mappatura export-only v0; non è dichiarata conformità completa
  né ingestione garantita da sistemi terzi.
- Il percorso SISS/FSE resta contestuale e `webapp-assisted`, senza
  sincronizzazione, writeback o invio prescrittivo diretto certificati.
- Nessun cloud o provider AI remoto è attivo di default; nessuna scrittura
  clinica viene applicata senza revisione esplicita.

## [0.7.2] - 2026-07-09

> Nota release: la `0.7.2` chiude la parità del boundary paired per il client
> Apple. Il client nativo raggiunge la web app sul ciclo di vita del paziente e
> sulle famiglie cliniche mancanti, sempre entro i confini local-first e senza
> hard delete remoto.

### Aggiunto

- **Ciclo di vita paziente sul boundary paired**: creazione via wire, cestino
  con soft-delete e motivazione cifrata, ripristino, tutti con concorrenza
  ottimistica e capability dedicata. Il client Apple crea e gestisce lo stato
  del paziente senza accesso diretto al database.
- **Prestazioni e protesica sul boundary**: nuove famiglie
  `/api/v1/network/service-prescriptions`, `service-prescription-items`,
  `service-catalog` e `prosthetic-prescriptions`, con concorrenza ottimistica
  (nuova colonna `version`) e superfici native corrispondenti. Nessun hard
  delete remoto.
- **Export FHIR del paziente lato client**: il bundle FHIR viene generato sul
  dispositivo dai dati già decifrati, con pre-check di validazione FSE che
  blocca gli errori e chiede conferma sui warning. Il server non vede mai il
  contenuto in chiaro, e un contratto golden garantisce l'equivalenza tra la
  generazione web e quella nativa.
- **Discovery e guardia di revisione paired**: `capabilities`, `identity` e
  `node` accettano l'autenticazione del client paired oltre al token locale, e
  una nuova rotta di revisione espone solo l'impronta pubblica della build per
  rilevare disallineamenti di versione dopo un aggiornamento.
- **Terminologia nativa**: autocomplete LOINC e UCUM nel form osservazioni del
  client Apple, appoggiato al boundary di terminologia.
- **Visita review-first da transcript sintetico**: boundary ADR 0072, workspace
  web per bozza visita manuale o dettata, endpoint interno
  `POST /api/visit-session/draft` e test deterministico su transcript sintetico.
  Nessuna acquisizione di audio reale, nessun raw audio persistito e nessuna
  scrittura clinica senza revisione esplicita.

### Migliorato

- **Concorrenza ottimistica generalizzata**: contratto `VERSION_CONFLICT`
  condiviso e PHI-safe esteso alle famiglie prestazioni e protesica, con le
  cancellazioni host protette dalla versione.

### Crediti

- Aggiunta la pagina [CREDITS.md](./CREDITS.md) con le attribuzioni in chiaro di
  ogni fonte di ispirazione, modello, libreria e runtime, con URL e licenze.

## [0.7.1] - 2026-07-03

> Nota release: `v0.7.1` consolida il grande ramo Apple/native e lo prepara al
> mainline: macOS diventa il fronte piu avanzato dell'app nativa, iPhone/iPad
> restano client paired sul modello `home-base`, e Linux/Windows entrano come
> gate di portabilita del core condiviso, non come promessa di app complete.

### Aggiunto

- **App Apple/native Fase 0 avanzata**: nuova shell Apple/home-base, design kit
  Vetro Clinico/Liquid Glass, workspace paziente condiviso, privacy shield,
  pannello runtime e flussi clinici nativi piu vicini alla web app.
- **Core Swift condiviso tri-OS**: `MediFlowCore` concentra logica portabile,
  filtri, contratti, cifratura, conflict handling, clinical scales, SQLite
  vendorizzato e test dedicati eseguibili su macOS, Linux e Windows.
- **Store locale native**: prime superfici read/write verso SQLite locale con
  vettori crypto, store pazienti, store clinico, concorrenza ottimistica e
  idempotenza dei create clinici.
- **Contratto ambulatori paired**: `GET /api/v1/network/ambulatories` entra nel
  contratto OpenAPI e nella documentazione della superficie `/api/v1`.

### Migliorato

- **CI native e tri-OS**: workflow GitHub separati per Apple native e core
  Linux/macOS/Windows; la gate Windows usa Swift corrente e SDK compatibile.
- **OSS export piu pulito**: artefatti temporanei, analisi interne e materiali
  di coordinamento/sviluppo restano fuori dall'export pubblico.
- **Narrativa pubblica piu aggiornata**: README, FAQ, roadmap e facciata OSS
  descrivono `0.7.1` senza il vecchio paragone con `0.3`, distinguendo web app,
  app Apple/native e core tri-OS.

### Confini

- macOS e il fronte nativo piu maturo; Windows e Linux dimostrano oggi
  portabilita del core e della CI, non parity applicativa completa.
- La release non introduce sync automatico, multi-master, hard delete remoto,
  integrazione SISS/FSE certificata, prescrizione regionale nativa o AI cloud
  di default.
- La 0.7.1 richiede CI verde su `main` dopo il merge della PR Apple/native
  prima di tag o pubblicazione.

## [0.7.0] - 2026-06-16

> ⚠️ Nota di compatibilità: l'unificazione del ciclo di vita delle sotto-risorse cliniche su `/api/v1` (`WUL-308`) è una breaking change per il client nativo macOS storico. L'adeguamento resta tracciato in `WUL-333`; la release `0.7.0` pubblica il mainline web/home-base, documentazione e facciata OSS aggiornate, mantenendo il limite nativo esplicito.

### 🔒 Sicurezza dati

- **Dati cifrati mai sovrascritti dal placeholder (`WUL-323`)**: se la decifratura di un campo fallisce, il valore cifrato originale viene preservato; la dicitura `[LOCKED DATA]` è solo di presentazione e non può più essere salvata al posto del dato reale.
- **Date dei backup pianificati coerenti (`WUL-319`)**: gli artifact di backup serializzano le date come stringhe ISO e il ripristino riconosce anche i valori numerici legacy, evitando date corrotte dopo un restore.
- **Soft-delete paziente (ADR 0066, `WUL-306`)**: l'eliminazione di un paziente scrive un tombstone reversibile (`deletedAt`/`deletionReason`) con version guard invece di cancellare la riga, senza orfanare i dati clinici figli e con contratto API invariato; nuovi strumenti admin `purge-patient` (erasure GDPR esplicita con dry-run, audit `patient.purged`) e `restore-patient` (audit `patient.restored`), più bonifica degli orfani storici in `fix-orphans` dietro flag esplicito. Rollback sicuro: il codice precedente ignora le nuove colonne.
- **Token di rete inerti a modalità spenta (`WUL-307`)**: con la modalità `network-home-base` disattivata i token dei client paired non possono più leggere o scrivere dati (`403 NETWORK_MODE_DISABLED`); i pairing restano conservati e tornano operativi alla riattivazione.
- **Scritture cliniche legacy più robuste (`WUL-345`)**: le scritture legacy su diario e profilo passano da version guard coerente, allineate al ciclo di vita `/api/v1`, riducendo i conflitti silenziosi.

### 🔌 API v1

- ⚠️ **Ciclo di vita unificato delle sotto-risorse cliniche (`WUL-308`)**: diario, terapie, checkup e osservazioni su `/api/v1` condividono ora version guard con `409` sulle scritture, liste che escludono i record soft-deleted (opt-in `includeDeleted`), soft delete su tutte le `DELETE` e audit che distingue eliminazione da aggiornamento. Breaking per il client nativo macOS, adeguamento tracciato in `WUL-333`.
- **Ambulatorio principale senza perdita di appartenenze (`WUL-309`)**: impostare l'ambulatorio dal profilo paziente aggiorna solo l'ambulatorio principale e non cancella più le altre appartenenze multi-ambulatorio, sia sul percorso `/api/v1` sia su quello di rete.
- **Hardening allegati, checkup e impostazioni (`WUL-326`)**: limite di dimensione sugli allegati (configurabile, default 25 MiB, risposta `413`), accettazione degli envelope cifrati lato client, verifica dell'esistenza del paziente, validazione input sulla creazione checkup (`400`), normalizzazione condivisa dei valori impostazioni, errori generici da `fix-orphans` e `update-awareness` protetto da sessione, mantenendo minimale il probe di revisione usato da launcher e lock screen.

### 🤖 AI/Documenti

- **Coda OCR per documenti senza testo (`WUL-237`)**: i documenti senza testo leggibile entrano in una coda visibile (pannello `Coda OCR`) con stati e motivi in italiano; dopo l'OCR il documento viene rielaborato in modo idempotente e nessuna proposta clinica viene generata finché il testo non è sufficiente.
- **Estrazione identità documentale più prudente (`WUL-324`)**: la data di nascita non viene più dedotta da una data qualsiasi del documento (meglio assente che sbagliata), le date non slittano più di un giorno per fuso orario e il riconoscimento del codice fiscale gestisce le omocodie.
- **Errori AI visibili e OCR con timeout (`WUL-325`)**: gli errori durante il download dei modelli Ollama vengono mostrati invece di apparire come successi, la generazione OCR ha ora un timeout configurabile e la redazione OpenMed non altera più il testo in ingresso, mantenendo corretti gli offset delle entità.
- **Safety gate AI più solidi (`WUL-358`)**: kill-switch induriti per Patient Insight, Smart Import e document synthesis, con model governance delle decisioni documentali; quando una lane è disattivata non può essere aggirata.
- **Readiness rollout AI consolidata (`WUL-355`)**: artifact e storage di readiness delle lane AI più robusti e verificabili prima di qualunque promozione prudente.

### 🖥️ Interfaccia

- **Meta-testo ripulito su tutta la superficie**: oltre cento stringhe di contorno rimosse o riscritte su cockpit, workspace, impostazioni, onboarding e modali (qualificatori `locale` ridondanti, istruzioni di navigazione dentro slot clinici, caption autoevidenti, duplicazioni come `Mac principale locale` + `Dati in locale` nel rail); gli stati vuoti dichiarano ora l'assenza del dato invece di suggerire dove cliccare.
- **Flusso paziente a un clic verso la Scheda**: `Apri scheda paziente` è l'azione primaria ovunque, la riga della lista ha un'azione diretta alla scheda, `Quadro` resta come vista in-cockpit senza rimontare la rotta, l'anteprima caso offre anche `Nuova voce` e `Documenti` (due clic per i task più frequenti) e i ritorni da diario, anagrafica e scale convergono tutti su `/patients/[id]/modules`.
- **Armonia visiva e dark mode completa**: palette semantica sobria con coppie dark dedicate (verde, ambra, blu, violetto e corallo reali al posto dello slate uniforme), scala tipografica normalizzata da 15 a 8 corpi, raggi e densità su token condivisi tra cockpit e workspace shell, gradiente AI sancito dal contratto ripristinato in forma desaturata; risolti i resti light in dark mode su nav impostazioni, righe agenda, toggle, sweep SISS e sfondo ambientale.
- **Accento blu sobrio (`WUL-232`)**: brand mark di cockpit, workspace e lock screen in blu, con focus ring, tinta del marchio e hover hairline accent nel workspace shell; le azioni primarie restano ink e il gradiente resta confinato al bottone AI.
- **Impostazioni riorganizzate (`WUL-297`)**: da pagina monolitica a sezioni con sidebar (Generale, Sicurezza e Dati, Intelligenza Artificiale, Avanzate), `/settings` come dashboard `Stato sistema` con redirect dei vecchi anchor, ricerca rapida CMD+K, toggle Privacy Mode sempre disponibile nell'header e conferme digitate (`RIPRISTINA`/`RESET`) per le azioni distruttive.
- **`Cosa rivedere adesso` in scheda paziente (`WUL-262`)**: riepilogo unico di ciò che attende revisione (insight, evidenze, smart import, archivio) con link diretti e motivi di blocco visibili, senza alcuna scrittura automatica.
- **Motivo dello stato non più perso (`WUL-310`)**: il form di modifica paziente salva di nuovo il campo `statusReason`.
- **Autocomplete ICD senza risultati obsoleti (`WUL-311`)**: i suggerimenti diagnostici scartano le risposte arrivate fuori ordine e usano un debounce, evitando liste incoerenti durante la digitazione.
- **Autocomplete ICD più leggibile (`WUL-339`)**: i suggerimenti diagnostici restano visibili e coerenti durante la digitazione (complementare al debounce/ordine di `WUL-311`).
- **Rifiniture impostazioni e cockpit (`WUL-340`)**: overview impostazioni e righe del cockpit più pulite e coerenti con la palette semantica.

### 🧰 Manutenzione

- **Riparazione database a prova di crash (`WUL-321`)**: `repair-db` usa il backup online di SQLite con checkpoint WAL, sostituzione atomica per rinomina, lock per percorso (una seconda riparazione concorrente riceve `409`) e recupero automatico al riavvio dei file residui, con fallback legacy `VACUUM INTO` al boot.
- **Svuota contenitore test più sicuro (`WUL-322`)**: la pulizia seleziona i pazienti per appartenenza effettiva al contenitore test, esclude chi ha appartenenze attive altrove e applica un soft delete dedicato (motivo `test-container-clear`) in un'unica transazione, con audit per paziente.
- **Contesto di build Docker più stretto (`WUL-320`)**: `.dockerignore` e igiene dei test rich-text riducono il contesto inviato al build.

## [0.6.0] - 2026-05-02

> Nota release: `v0.6.0` formalizza il ciclo post-`v0.5.0`: MediFlow non e piu
> soltanto web app locale + AI governata, ma un sistema local-first con Mac
> `home-base`, primi client Apple paired, document intelligence artifact-first,
> scope sync completo, hard delete remoto, attachment remoti, cataloghi remoti,
> runtime AI remoto di default e integrazione regionale nativa certificata.

### ✨ Aggiunto

- **Update awareness locale**: pannello Impostazioni per confrontare versione installata e versione disponibile dichiarata da runtime/manifest locale, con changelog minimo e azione `Piu tardi` senza egress automatico.
- **Home-base read-only eseguibile**: modalita `network-home-base`, overview Settings, pairing PHI-safe e primo data plane `/api/v1/network/patients*` protetto da `paired client + sessione operatore`.
- **Mac home-base packaged**: il bundle macOS usa la shell Apple/home-base come entrypoint, gestisce esplicitamente backend web production e proxy TLS con stop bounded/escalation, e mantiene Ollama/Docker-ICD come diagnostica read-only non app-managed.
- **Client iPhone/iPad paired non-AI**: lista/dettaglio pazienti, cache mobile cifrata con stato offline degradato e primi workflow online versionati sui moduli core tramite `/api/v1/network/*`, senza accesso diretto a SQLite.
- **Write paired profilo e diario**: boundary `/api/v1/network/patients/{id}` e `/api/v1/network/patients/{id}/entries*` con capability dedicate, `version`, conflitti `409` PHI-safe e soft delete del diario.
- **Write paired terapie**: boundary `/api/v1/network/patients/{id}/therapies*` con capability dedicate, `therapies.version`, soft delete e niente prescribing SISS o campi AI/document-derived.
- **Write paired osservazioni**: boundary `/api/v1/network/patients/{id}/observations*` con capability dedicate, `observations.version`, soft delete, `409` PHI-safe e audit, senza hard delete remoto o campi AI/document-derived.
- **Write paired checkup**: boundary `/api/v1/network/patients/{id}/checkups*` con capability dedicate, `checkups.version`, soft delete, `409` PHI-safe e audit, senza hard delete remoto o campi AI/document-derived.
- **Document intelligence piu esplicita**: first slice runtime del `document evidence ledger` con artifact `parse/evidence` cifrato sugli allegati e primo consumer artifact-first in `AI Patient Insight`.
- **Parse/evidence section-aware**: artifact documentali con `sectionMap`, ancore `page/section/snippet` e conflitti terapeutici reviewable senza migrazione DB o auto-write.
- **Nuova anagrafica document-driven reviewable**: create-flow da documento con review esplicita, riconciliazione locale ICD/AIFA e persistenza prudente delle terapie confermate.
- **Clinical Workbench unico su `main`**: preview profiles runtime ritirati; AI, Smart Import e contesto paziente SISS/FSE vivono nella shell ufficiale.
- **Corpus SISS/FSE locale**: manifest sorgenti, sync incrementale e report di freschezza preparano le integrazioni regionali future senza entrare nel runtime clinico.
- **Lane AI opt-in e shadow-only piu disciplinate**: comparator cloud `gpt-5.4` per engineering interno e adapter OpenMed `redaction.v1` separato dal runtime clinico.
- **MLX parity benchmark-visible**: MLX e visibile in benchmark, registry comparativo e diagnostica home-base read-only, con guard dedicato; Ollama resta runtime clinico standard e OCR resta Ollama-only.

### 🧪 Migliorato

- **Smart Import piu prudente**: normalizzazione therapy-state, guard su terapie `manual-only` o senza posologia sufficiente e soppressione dei duplicati referral-only quando la fonte non introduce novita clinica.
- **Input documentali piu robusti**: normalizzazione condivisa per PDF/CDA/CCD e riuso della stessa recovery path nei consumer documentali principali.
- **Resolver clinici benchmarkabili**: runner dedicati WHO ICD-11 e AIFA per misurare recall, latenza e mismatch reali sul catalogo locale.
- **Parity legacy chiusa**: i tracker web/macOS storici sono stati rolluppati, con click-map e manifest Apple-wide a distinguere evidenza coperta da gap futuri.

### 🔒 Hardening

- **Shell locale piu resiliente ai drift di revisione**: fingerprint di sorgente, endpoint `/api/system/revision`, reload soft delle tab attive e reset `.next` source-aware nello start script.
- **Boundary paired piu espliciti**: profilo, diario, terapie, checkup e osservazioni hanno capability e ADR dedicate, con hard delete remoto, sync, cataloghi e campi AI/documentali fuori scope.
- **Standalone runtime guard**: il bundle home-base blocca artefatti locali, database, tmp e documenti privati prima di copiare il backend production nel `.app`.

### 📚 Documentazione

- **Lettura completa dello stato sistema**: aggiunto `docs/STATE_OF_THE_SYSTEM.md` come punto canonico unico per prodotto, runtime, dati, sicurezza, AI/document intelligence, home-base, SISS/FSE e Apple clients; il riferimento allora presente allo split private/OSS è stato poi superato da `WUL-477`.
- **Repo/GitHub riallineati al runtime reale**: README, piani, walkthrough, topologia dati, roadmap e sintesi architetturale descrivono ora `home-base` read-only, artifact `parse/evidence`, comparator/shadow lane e guard di revisione della shell locale.
- **Narrativa `v0.6` piu chiara**: README, FAQ, roadmap, architettura e mappe documentali raccontano lo stato corrente senza confronti interni, con Clinical Workbench unico, boundary SISS attuale, `home-base` packaged e client Apple paired.
- **Sweep WUL-203**: riferimento, supporto e overview docs riallineati allo stato corrente di `main`, con rimozione dei residui che presentavano i preview profiles come runtime disponibile.
- **Copy pubblico piu armonico**: le superfici GitHub privilegiano prodotto, architettura e uso reale, senza rimandi a processi interni o screenshot non piu rappresentativi.
- **Release narrative `v0.6.0`**: documentazione privata e OSS riallineata per presentare home-base, Apple paired, document intelligence artifact-first e governance chiusa come release corrente.

## [0.5.0] - 2026-03-29

> Nota release: `v0.5.0` consolida il lavoro UI/AI entrato su `main` dopo `v0.4.0`. La shell macOS storica resta fuori scope e continua la **riscrittura controllata**; restano invarianti il contratto locale `/api/v1`, il trasporto TLS e i vincoli security/local-first.

### ✨ Aggiunto

- **Governance AI locale più esplicita**: envelope condiviso `mediflow.ai.extract.v1`, benchmark headless sui task contract, benchmark `smart import` e registro candidati locali con artifact versionabili.
- **Lane benchmark-only separate per toolkit clinici esterni**: benchmark `redaction.v1` e `clinical_entities.v1` con adapter locali `OpenMed`/`HUMADEX`, runbook dedicati e stop-rules esplicite senza toccare il runtime applicativo.

### 🧪 Migliorato

- **Interfaccia clinica web**: scheda paziente, lista, form e shell impostazioni convergono verso una gerarchia visiva più leggibile, con linguaggio `liquid glass` più disciplinato e first fold più operativo.
- **Coerenza operativa web/native**: attribuzione audit per i client native preservata sul mainline e refresh auth/preview più affidabile dopo sblocco o bootstrap locale.

### 🐛 Risolto

- **Verify loop locale**: `eslint` torna confinato ai sorgenti e non attraversa più gli artifact generati locali in `tmp/**` e `.venv_openmed/**`.
- **Benchmark CLI generativi**: i runner TypeScript usati con `node --experimental-strip-types` risolvono di nuovo correttamente i moduli relativi, evitando il fail immediato in module resolution.

### 📚 Documentazione

- **Narrativa release riallineata**: README, roadmap, piano engineering e mappa documentale canonica raccontano ora `v0.5.0` come release corrente, lasciando `v0.4.0` come baseline storica e spostando home-base/native rebuild nel `post-v0.5`.

## [0.4.0] - 2026-03-19

> Nota release: dopo `v0.4.0` il filone `macOS/parity` viene sospeso e spostato in **riscrittura controllata** della shell nativa. Restano fonte di verita il contratto locale `/api/v1`, il trasporto TLS e i vincoli security/local-first; la delivery native sul vecchio client non continua oltre questo snapshot.

### ✨ Aggiunto

- **Smart import reviewable nel profilo paziente**: suggerimenti locali e confermabili per diagnosi ICD-11 e terapie a partire da note, diario clinico e documenti già analizzati.
- **Pipeline documentale OCR-first strutturata**: archivio intelligente con sintesi, qualità documento e autofill prudente delle sole diagnosi ICD esplicite.
- **Contratto `/api/v1` esplicito e conflict-aware**: baseline OpenAPI versionata, guard anti-drift, `version` ottimistico sui pazienti e risposta `409 VERSION_CONFLICT` coerente tra web e superfici condivise.
- **AI Patient Insight spiegabile**: citazioni claim-level, sezione `Fonti usate per i claim`, limiti noti espliciti, esclusione di note narrative contaminate e guardrail su output deboli o inconsistenti.
- **AI Patient Insight configurabile**: nuovi mode `full-auto` / `pro`, preset hardware e tuning locale dalle impostazioni senza dipendenze cloud.
- **Lifecycle backup v1 completo**: artifact con manifest e preflight restore, scheduler notturno locale via `launchd` e retention `keep-last-N` con anteprima dry-run/apply.
- **Cambio PIN zero-knowledge**: rotazione delle credenziali con re-wrap client-side della master key, senza ricifrare il dato clinico lato server.
- **Terminology registry locale**: versione attiva dei sistemi terminologici persistita in `settings` e letta dalle route `/api/v1/terminology/*`.
- **Integrazione SISS foundation**: baseline canonica, adapter locale con error taxonomy/correlation ID e handoff controllato dal pannello prescrizione.
- **Audit trail operativo**: writer append-only PHI-safe, attribuzione attore coerente e primo riepilogo analytics da eventi audit.

### 🧪 Migliorato

- **Operabilità documentale**: l'Archivio Intelligente può essere ripulito per singolo documento o completamente, con refresh coerente di `AI Patient Insight`, e ora persiste anche le terapie estratte dai documenti in `documentInsights`.
- **Patient PDF report**: report esteso con sezioni cliniche più complete e copertura automatica sulle sezioni generate.
- **Clinical facts benchmark**: introdotto il corpus sintetico per osservazioni `LOINC/UCUM`, con decisione `hybrid` di default e fallback `rules` tracciato.
- **Stabilizzazione web/core pre-version-bump**: normalizzazione condivisa dei payload paziente, parsing condiviso dei campi strutturati, gate `typecheck` stabile e scomposizione incrementale dei file più densi (`SecurityProvider`, `SettingsPage`).
- **Tooling di progetto**: strumenti di manutenzione piu ordinati, import backlog automatizzato e controllo piu esplicito della pubblicazione.

### 🐛 Risolto

- **Header diagnosi ICD in scheda paziente**: i campi JSON del paziente vengono di nuovo deserializzati correttamente lato web e l'intestazione mostra chip ICD leggibili con stato vuoto esplicito.
- **OCR smart su immagini e input localmente supportabili**: upload, import e diario condividono ora la stessa detection documentale; immagini comuni passano nel flusso OCR senza rifiuti ambigui.
- **Import da impegnativa più prudente**: nome e cognome non vengono più popolati con placeholder template come `NOME` e `COGNOME` quando il dato reale non è affidabile.
- **Warning build `pdfjs-dist/canvas`**: caricamento server-side differito per eliminare il rumore in `next build` senza introdurre dipendenze extra.
- **Restore backup artifact**: ripristino reso sincrono e protetto da un gate preflight esplicito prima della fase distruttiva.
- **Drift di review/stato**: riallineati branch, worktree e issue principali per ridurre falsi `In Review` o `Done` non supportati da `main`.

### 🔒 Hardening

- **Contract checks** su `/api/v1` per prevenire modifiche non documentate o breaking change silenziosi.
- **Integrity guardrails** su write path paziente con semantica conflict-aware e payload PHI-safe.
- **Never-regress policy eseguibile**: check automatici contro credenziali di default, egress non voluto, telemetria e regressioni zero-knowledge.
- **Policy auth più robuste**: lockout persistito sui tentativi falliti e bootstrap secure-first per i token locali.

### 📚 Documentazione

- **Walkthrough e mappe canoniche aggiornate** per flusso OCR-first, smart import reviewable, backup scheduler/retention, parity sweep e governance OpenAPI.
- **Baseline e matrici canoniche** aggiunte per GTW/FSE, SISS certificato, benchmark clinical facts e stabilizzazione web/core pre-release.
- **Freeze esplicito del filone macOS**: patch notes, roadmap e guide native chiariscono che la parity macOS entra in rebuild controllato dopo `v0.4.0`, senza bloccare l'evoluzione web/core.
- **Indice markdown e playbook operativi** estesi per rendere ricostruibile il lavoro tra repository, documentazione e verifiche.

## [0.3.1] - 2026-02-18

### ✨ Aggiunto

- **Terminology v1 (thin slice)**: endpoint versionati `/api/v1/terminology` (`systems`, `search`, `resolve`) per codifiche cliniche estendibili.
- **Osservazioni cliniche (LOINC + UCUM)**: Primo percorso verticale completo su schema, API web/v1 e contratti client native.
- **Pre-check export FSE**: Validazione documentale pre-export con semantica `error` (bloccante) e `warning` (confermabile).
- **Export FHIR più visibile**: CTA esplicita in scheda paziente e labeling utente più chiaro.

### 🧪 Migliorato

- **Terapie first-class AIC + ATC**: allineamento su schema, API web, API v1 e client native.
- **Live query più efficienti**: ottimizzato refresh e caricamento su percorsi ad alta frequenza di update.
- **Coerenza UX FHIR/FSE**: nomenclatura e percorso export resi espliciti in UI.

### 🔒 Hardening

- **Validazione payload più stretta** su ambulatori e operazioni bulk pazienti (`assign`, `unassign`, `move`, `duplicate`).
- **Status normalization + 404 coerenti** su route item (`entries`, `therapies`, `checkups`) in superficie web e v1.
- **Regole ambulatori più robuste**: vincolo single-default e protezioni su cancellazione con pazienti collegati.

### 📚 Documentazione

- **Mappa canonica documentazione** (`docs/README.md`) con ordine fonti e responsabilità per tema.
- **Classificazione documenti** con stato `CANONICAL`, `SECONDARY`, `LEGACY`.
- **Allineamento release docs**: intestazioni versione, roadmap e metadati documentali.

### 🙏 Tributo OpenHospital

- Questo rilascio è anche un tributo a OpenHospital: non una copia 1:1, ma un percorso di apprendimento e adattamento di pratiche mature (guardrail, integrità dati, contratti API espliciti, auditabilità) al modello local-first/zero-knowledge di MediFlow.
- La traiettoria di allineamento resta esplicita e incrementale, con evidenza operativa mantenuta separata dal racconto di prodotto.

### 🗓 Timeline (ieri e oggi)

- **2026-02-17**: snapshot di sicurezza pre-riordino (`0fb40c1`) per congelare lo stato prima degli interventi strutturali.
- **2026-02-18**: delivery di thin slice terminologie/FSE, hardening API, ottimizzazioni live query, UX export FHIR/FSE e riordino documentazione strategica.

## [0.3.0] - 2026-01-21

### ✨ Aggiunto

- **Onboarding Wizard**: Nuova procedura guidata al primo avvio per la configurazione del Profilo Utente (Nome Medico, Clinica) e consenso Privacy.
- **Profilo Utente Dinamico**: La Sidebar e l'intestazione ora mostrano i dati configurati dall'utente invece di placeholder statici.
- **Backup & Restore**:
  - Esportazione completa del database e delle chiavi di sicurezza in formato JSON cifrato (`.mediflow`).
  - Procedura di ripristino (distruttiva) per recuperare i dati su una nuova installazione.
- **Tabella Impostazioni**: Nuova tabella `settings` nel database IndexedDB per gestire le preferenze utente.
- **GDPR Compliance**:
  - Aggiunto disclaimer chiaro nel README sullo stato "Best Effort" della compliance.
  - Implementato "Privacy by Design" tramite crittografia locale.

### 🔒 Sicurezza

- **App Lock**: Sistema di blocco automatico con PIN.
- **Encryption at Rest**: Tutti i dati sensibili (note, diario, contatti) sono cifrati con AES-GCM-256 prima di essere salvati su disco.
- **Zero Knowledge**: Le chiavi di cifratura sono derivate dal PIN utente e non lasciano mai il dispositivo.

### 🐛 Risolto

- **Fix Duplicati Cursore**: Corretto un bug critico in `lib/db.ts` che causava loop infiniti e duplicati visivi nelle liste paginated quando il cursore raggiungeva la fine (EOF).
- **Fix Build Types**: Risolti errori TypeScript relativi all'interfaccia `DBCoreMutateRequest` e `AppSetting`.

### 📦 Infrastruttura

- **Docker All-in-One**: Nuovo `docker-compose.yml` che avvia App (Next.js), ICD-API e Ollama.
- **Script di Avvio**: `Start_MediFlow.command` semplificato per macOS ("Click & Run").
