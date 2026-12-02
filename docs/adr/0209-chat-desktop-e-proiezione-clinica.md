# ADR 0209. Quali dati della scheda può ricevere la chat desktop

2 dicembre 2026 · Proposta in attesa di deliberazione. Refs WUL-756, WUL-918.

## Percorso dei dati

Nel percorso rigoroso «Zero-Leak» il medico cerca il codice fiscale nel Web di MediFlow. Per la voce usa il microfono della scheda con `mediflow-voice` e rivede la trascrizione in locale. Al modello possono arrivare soltanto fatti clinici tipizzati con riferimenti casuali. Codice fiscale, nomi, ricerca, audio, trascrizione originale ed identificativi interni restano in MediFlow. Una combinazione rara di fatti clinici può comunque rendere riconoscibile una persona. Il profilo rigoroso richiede anche una postazione isolata ed un destinatario verificato. [ADR 0160](./0160-mediflow-in-desktop-chat.md) · [ADR 0204](./0204-servizio-locale-della-voce.md)

Il medico può invece digitare o dettare nel client nativo di ChatGPT.app con Codex o di Claude.app con Claude Code. In questo caso il prompt raggiunge il provider **prima di MediFlow**, anche quando contiene il nome del paziente o informazioni su un terzo. MediFlow può minimizzare ogni successiva lettura dall’archivio ed escludere quegli interventi dalla proposta per il paziente in sala. Il testo già ricevuto dal provider rimane soggetto alla conservazione dell’host.

Il contratto vale dal primo rilascio su macOS, Windows e Linux. L’autorità deriva dalla sessione Web sbloccata e dal mandato per l’operazione. Le eventuali comodità di sistema, come Touch ID o Keychain, sono opzionali. Il nucleo usa le API comuni di Node.

## Anteprima e consegna

Il proprietario associa ogni richiesta alla sessione Web, alla scheda, alla generazione dell’archivio, alla selezione di paziente e visita, alla fonte con la sua revisione, al turno autenticato, all’operazione ed al destinatario. L’adattatore privato deve attestare il singolo turno e verificare host e provider. Se il processo serve più conversazioni e manca il legame con la richiesta, resta disponibile la navigazione. Il mandato server ed il consenso sui byte sono entrambi necessari. [ADR 0193](./0193-egress-clinico-controllato-dal-server.md)

Il contratto iniziale ammette diagnosi ICD-11 e terapie ATC riscontrate nel catalogo locale, negazioni ed incertezze, stato della terapia, dose ed unità, stato dei controlli, giorni relativi e sei misure del catalogo LOINC. Per le misure verifica unità e limiti di rappresentazione. La fonte locale identifica il paziente cui si riferisce il fatto ed eventuali persone che lo riferiscono. L’adattatore deve fornire fatti riconducibili a quella revisione. Un passaggio narrativo senza rappresentazione affidabile rimane locale e rende parziale la copertura. Un fatto malformato o attribuito ad un altro paziente invalida la preparazione. Il consenso del medico non apre un campo di testo libero. Il riconoscimento di entità e la proiezione del profilo dell’[ADR 0194](./0194-profilo-pseudonimizzato-per-la-chat-esterna.md) restano ingressi distinti.

Il medico dispone di 30 secondi per confermare l’anteprima, con indicazione dell’operazione e dell’app. La porta consegna una volta sola gli stessi byte UTF-8 su cui il medico ha confermato l’impronta SHA-256. L’impronta serve al confronto in memoria. Ciascun host ha un proprio consenso. Un nuovo turno riceve nuovi riferimenti anche sullo stesso host. Dopo cinque minuti senza attività Web la vista perde l’autorità. Il traffico della chat non prolunga il termine. [Decisione D4](../releases/0.9.1-contract.md)

Il proprietario Web registra il rilascio come risorsa della sessione. Blocco, chiusura o ricaricamento della scheda, cambio di selezione o archivio, disconnessione e revoca ritirano le capacità interessate. Il titolare della selezione deve segnalare anche un cambio seguito dal ritorno al paziente precedente. Alla ripresa di una preparazione asincrona e prima di consegna o ricomposizione il proprietario ricontrolla selezione, mandato e revisione. I riferimenti si risolvono solo in RAM. Alla chiusura si eliminano i riferimenti alle corrispondenze e si annullano le letture pendenti. Il riavvio richiede un nuovo consenso.

## Rifinire la visita nella stessa conversazione

La chat può restituire un riferimento per ciascun fatto nell’ordine del rilascio. Il proprietario verifica destinatario, tipo di proposta, paziente, fonte, revisione, fatto, numero dei riferimenti ed identità di ciascuna persona nella posizione e nel ruolo originali. Due caregiver della stessa visita mantengono posizioni distinte. La ricomposizione restituisce alla scheda locale i riferimenti clinici della fonte.

Il medico può rifinire una bozza di visita in più passaggi. Ogni ritorno dichiara la revisione della bozza che intende sostituire. Può collocare un fatto in anamnesi, reperti, valutazione o piano, lasciarlo tra le tangenti scartabili, oppure isolarlo come tratto per conto di terzi, interruzione o telefonata. Soltanto i fatti del paziente selezionati entrano nella parte clinica. I tratti già classificati localmente come estranei restano esclusi fin dalla preparazione. La bozza accetta fino a 32 rifiniture ed una chiusura. Una revisione superata o una risposta incompleta viene scartata per intero. I passaggi lavorano sul contenuto già autorizzato. La consegna di nuovi byte clinici richiede un nuovo gesto.

La vista MCP App `ui://` prevista è una scheda dinamica nello stile **Punto d’inchiostro**. Il medico potrà consultare la proiezione, rifinire la bozza e confermare la versione che vuole sottoporre al Web. La carta riceverà soltanto dati ammessi. La decisione clinica con scrittura in archivio spetta a «Da decidere». [ADR 0202](./0202-da-decidere-e-decisione-voce-per-voce.md)

## Prova e confini della decisione

La suite `lib/desktop-chat/release-owner.test.ts` usa il proprietario reale delle sessioni Web, fonti sintetiche ed una porta in memoria. Il modello `docs/formal/desktop-chat-release/DesktopChatRelease.tla` astrae due host con un turno ciascuno, un cambio di paziente, archivio e revisione ed una rifinitura prima della chiusura. `Complete` controlla la ripresa di `prepare`, `Consume` il consumo sincrono, `Return` la verifica e l’avanzamento della bozza. `Revoke` comprende il ritiro esplicito, la chiusura e la scadenza. I test sul codice misurano le soglie temporali e verificano i byte, il catalogo ed i singoli posti dei referenti.

Per ripetere il controllo diretto, eseguire TLC 2.19 (tla2tools v1.7.4) su `DesktopChatRelease.tla` con `-config MC.cfg`. In una copia della configurazione, porre a `FALSE` una sola delle sette costanti `Check*` per volta. Le invarianti sulla riga `INVARIANTS` corrispondono nello stesso ordine. Sostituire poi quella riga con una sola delle invarianti `NoTwoRecipientsWitness` e `NoRefinedFinishWitness` per ottenere le tracce di raggiungibilità.

Questa PR consegna il proprietario ed il contratto. Il collegamento alla selezione effettiva, ai cataloghi dinamici, al canale MCP autenticato, alla carta ed al deposito durevole richiede prove nelle PR di integrazione. Prima dell’uso clinico occorrono la deliberazione sul confine dei dati, la valutazione dei passaggi esclusi ed il collaudo nelle app sulle piattaforme dichiarate.
