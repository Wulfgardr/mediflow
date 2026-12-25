# ADR 0202: «Da decidere» e decisione voce per voce di una visita

Data: 2026-11-25

Stato: **Accettato** da Leonardo il 25/11/2026 (voce `da-decidere` della pagina
«Decisioni del 25 novembre»: «si fa subito»). Riferimenti: WUL-960, WUL-952,
[ADR 0190](0190-mandato-agenti-e-cassetta-della-visita.md),
[ADR 0191](0191-conferma-da-chat-e-cassetta-senza-finestra.md),
[ADR 0195](0195-materiale-dell-agente-dopo-il-gesto-del-medico.md),
ADR 0175 e 0176 (Dossier da cartella ed estrazione preparata).

## Problema

Ciò che aspetta una decisione del medico sta in code separate: le visite in
«In arrivo», che si applicano solo per intero (ADR 0195, punto 4), e le
proposte dai documenti nella revisione Dossier, che si decidono una per una.
Una visita con una sola voce dubbia (una dose, una ricetta che non vale, un
farmaco di un familiare) resta ferma, oppure si applica tutta. Leonardo ha
chiesto una pagina sola, con la fonte accanto alla voce, e la decisione voce
per voce anche per le visite.

## Decisione

1. **Una pagina, nessun dato proprio.** «Da decidere» (`/da-decidere`) legge
   le code che esistono già e scrive solo attraverso gli scrittori che hanno
   già audit e prove. Il filtro «Visite» è «In arrivo»; il filtro «Documenti»
   è la revisione Dossier (ADR 0175 e 0176), con lo stesso componente.
   `/in-arrivo` porta al filtro «Visite»; `/patients/import/dossier` resta
   dov'è. Le domande sul significato delle locuzioni avranno un loro filtro
   quando esisteranno.
2. **La visita intera non cambia.** «Applica la visita», «Applica tutte le
   visite senza dubbi» e la conferma nativa con Touch ID (ADR 0191) scrivono
   in una transazione tutte le voci ancora da decidere, come prima.
   Quando occorre una scheda nuova, il medico conferma e può correggere
   codice fiscale, nome e cognome nella singola visita. La scheda e le voci
   entrano nella stessa transazione. Il client propone i nomi nell’àncora
   cifrata quando l’estrazione li indica senza valori discordanti. Il medico
   può compilare anche una visita depositata con il solo codice fiscale. Il punto 4
   dell'ADR 0195 resta vero per quel percorso: una richiesta che non comprende
   tutte le voci ancora da decidere è rifiutata.
3. **Decisione voce per voce, su un percorso distinto.** Una voce di una
   visita in arrivo si decide con un gesto: **Tieni**, **Correggi**, **Scarta**.
   Il server riceve una sola voce per richiesta (`decideAgentVisitItem`) e la
   scrive con lo stesso scrittore della visita intera, nella stessa
   transazione dell'audit.
4. **Scarta scrive solo l'audit.** L'evento `agent.item.discarded` registra
   chi e quando, senza dati clinici e senza toccare la versione della scheda.
   Una voce scartata non rientra più fra quelle da decidere, neanche per la
   visita intera.
5. **Correggi è Tieni con il valore del medico.** I campi corretti passano
   dallo stesso scrittore; l'audit porta il segno `corrected` e la provenienza
   sigillata porta passaggio e file della fonte con `corrected: true`.
6. **Una correzione non perde nulla in silenzio.** Se Correggi cambia il
   farmaco o il principio attivo di una terapia, i codici AIC e ATC depositati
   non entrano in scheda: valevano per il farmaco proposto. Il modulo lo dice
   solo in quel caso. Se cambia solo dose, posologia, stato o date, i codici
   restano. Una diagnosi o un'esenzione già in scheda (stesso codice e
   sistema, oppure stessa descrizione senza codice) non si tiene e non si
   corregge restando uguale: la decisione viene rifiutata, la voce mostra «Già
   in scheda» e il medico la scarta o modifica la voce dalla scheda. Una
   correzione che cambia il codice entra come diagnosi nuova. La visita
   intera non cambia: la voce mostra già «In scheda: …» prima di applicare.
7. **Decisioni nella prima visita (WUL-976).** Tieni, Correggi e Scarta
   restano in sospeso nel browser fino a «Crea scheda e applica la visita».
   Il server controlla che ogni voce depositata sia tenuta, corretta o
   scartata. Crea la scheda, scrive le voci tenute e registra tutte le
   decisioni nella stessa transazione.
8. **La conferma con Touch ID non parte** su una visita già decisa in parte:
   la si finisce dal Web.
9. **Stato della terapia.** Quando il documento non indica se la terapia è
   in corso, sospesa o conclusa, il medico sceglie lo stato. La scelta vale
   anche per l’applicazione della singola visita, compresa la prima, e
   compare in `physicianFields` nella provenienza sigillata. La coda in
   blocco e Touch ID lasciano la scelta al medico nella visita.
10. **Scarto della visita (WUL-976).** Dopo la conferma la visita esce dalla
    coda. Il registro conserva lo scarto della visita e quello delle voci
    ancora in attesa. Le voci già in scheda restano salvate. La sessione e la
    revisione devono essere correnti. La cassetta deve appartenere alla
    sessione per utente e archivio. Il gesto scrive solo audit ed è
    disponibile anche se il deposito è ancora in corso o bloccato.
11. **Applicazione in blocco (WUL-976).** «Applica tutte le visite senza
    dubbi» mostra l’avanzamento, quante visite ha applicato e quante restano,
    raggruppate per motivo.

### Stati di una voce

| Stato | Da dove | Effetto | Audit |
| --- | --- | --- | --- |
| da decidere | deposito della cassetta | nessuno | `agent.item.deposited` |
| in sospeso | decisione nella prima visita | resta nel browser fino alla creazione della scheda | all’applicazione |
| tenuta | Tieni, oppure visita intera | scritta in scheda con la fonte | scrittore + `agent.item.applied` |
| corretta | Correggi | scritta con il valore del medico | scrittore + `agent.item.applied` con `corrected` |
| scartata | Scarta | nessun dato clinico | `agent.item.discarded` |

Gli stati tenuta, corretta e scartata sono finali.

### Stati di una visita

| Stato | Condizione | Dove si vede |
| --- | --- | --- |
| in attesa | nessuna voce decisa | «Visite» |
| decisa in parte | almeno una voce decisa, almeno una da decidere | «Visite», con le voci decise segnate |
| applicata | ogni voce tenuta o corretta | esce dalla coda; `agent.visit.applied` con `cassette_complete` |
| decisa | ogni voce decisa, almeno una scartata | esce dalla coda; `agent.visit.decided`, **mai** `cassette_complete` |
| scartata | conferma di «Scarta la visita» | esce dalla coda, `agent.visit.discarded` |

### Che cosa controlla il server a ogni gesto

Nella stessa transazione `immediate`, prima di applicare la visita o decidere una singola voce:

- sessione Web dell'amministratore, generazione dell'archivio della cassetta,
  chiusura auditata sotto un mandato autorizzato al deposito e operazioni
  comprese nel perimetro originario. Dopo la chiusura, scadenza e revoca
  del mandato lasciano disponibile la revisione Web. La revoca della
  registrazione o del client blocca la visita. I mandati non distinguono
  una revoca per compromissione da una revoca ordinaria. La conferma
  nativa continua a richiedere il mandato attivo oltre alla prova del gesto;
- cassetta chiusa e alla revisione vista dal medico;
- voce depositata in quella cassetta, con lo stesso tipo, e ancora da
  decidere;
- per Tieni e Correggi: scheda attiva alla versione vista dal medico, e nessuna
  scrittura precedente della stessa visita su un'altra scheda.

Una richiesta identica già eseguita restituisce la stessa ricevuta senza
scrivere. Ogni altra richiesta su una voce già decisa è rifiutata senza
scrivere.

## Invarianti

Il modello `docs/formal/agent-item-decision/ItemDecision.tla` le controlla con
TLC, con richieste duplicate, ritardate e concorrenti, visita intera inclusa:

- `OnceWritten`: nessuna voce si scrive due volte;
- `DiscardWritesNothing`: una voce scartata non ha scritture;
- `EveryWriteAudited` ed `EveryDiscardAudited`: ogni gesto lascia il suo
  audit;
- `OneRecipient`: le voci di una visita finiscono in una sola scheda;
- `AppliedMeansAllKept`: una visita risulta applicata solo se ogni voce è
  stata tenuta o corretta;
- `DeniedChangesNothing`: una richiesta priva di autorità di revisione
  non cambia dati. Nel modello, scadenza e revoca rappresentano la
  perdita di tale autorità, per esempio alla scadenza della sessione o
  alla revoca dell’agente.

Togliere a turno ciascuna delle quattro guardie del server viola la regola
corrispondente. Le prove sul codice stanno in
`lib/agent-visit-item-decision.test.ts`.

## Identità della nuova scheda

- Il browser cerca nella trascrizione e nei PDF già aperti i nomi compatibili
  con le prime sei lettere del codice fiscale scritto nel campo
  (`findTaxCodeNames` in `lib/domain/documents/dossier-identity.ts`). Il codice
  conferma un nome letto, non lo produce: il codice scritto nel testo, anche a
  gruppi, compitato o con le cifre a parole, è escluso dalla ricerca. Le sei
  lettere, nell’ordine del codice, contano come codice quando il testo nomina
  un codice («codice», «CF», «C.F.»), oppure quando le seguono anno, mese e
  giorno.
  I PDF generati dal deposito a partire dalla nota e dalla trascrizione non
  contano come fonte.
- Nessun nome letto riempie i campi da solo: ognuno è un pulsante con la sua
  frase, e la frase che nomina un familiare o un accompagnatore lo segnala. Il
  nome scritto nel deposito resta nei campi.
- La ricerca si rifà quando cambia il codice. Se non trova nomi, la schermata
  lo dice. Se non riconosce la frase del codice, per esempio con «ottanta» a
  parole, non mostra nulla: non può affermare che il codice manchi.
- Codice, nome e dichiarazioni sugli omonimi stanno in `lib/agent-incoming.ts`,
  legati a visita e revisione. Il medico può aprire una scheda simile e tornare
  senza riscriverli; il blocco e la chiusura della sessione li cancellano,
  anche quando la rilettura periodica della coda non è attiva.
- Un 401 o un 403 alla rilettura della coda, del profilo o dell’ambulatorio
  attivo significa sessione finita: la chiusura è immediata e riguarda solo la
  sessione che aveva avviato la lettura. Un 403 su una scrittura può dipendere
  anche dalla cassetta o dal trasporto: il browser rilegge l’elenco e chiude solo
  se anche quello è negato.
- Un nome simile (`isPatientNamesake` in `lib/patient-identity.ts`) o la stessa
  sigla ferma la creazione finché il medico non dichiara che è un’altra persona.
  A parità di cognome basta che un nome sia contenuto nell’altro: Anna e
  Annamaria chiedono la scelta del medico, Mario e Maria no.
- La dichiarazione vale per la scheda nella versione mostrata (`seenChart`):
  se la scheda cambia dopo, il medico la rivede e dichiara di nuovo.
- Il server ripete il confronto nella transazione che crea la scheda e risponde
  409 con le schede non ancora dichiarate. Il browser le mostra e rilegge
  l’elenco dei pazienti senza riusare una lettura avviata prima del rifiuto.
- Browser e server guardano le stesse schede: quelle assegnate all’ambulatorio
  in `patients_to_ambulatories`, archiviate comprese, eliminate escluse. Un nome
  simile in un altro ambulatorio non viene chiesto né mostrato.
- La visita si abbina con il codice del deposito, non con quello corretto nel
  campo. La schermata invita a completare una scheda esistente solo quando
  l’abbinamento poi avviene: codice del deposito valido e scheda senza codice.

## Scheda di una visita senza codice

Una visita depositata senza codice fiscale ([ADR 0190](0190-mandato-agenti-e-cassetta-della-visita.md))
entra solo nella scheda che il medico indica.

- `inspectAgentVisit` è l'unico punto che calcola il destinatario. La scelta
  arriva da `lib/agent-incoming.ts`, legata a visita e revisione, e da lì in poi
  la visita segue le regole di tutte le altre.
- Una sola lista, in `app/da-decidere/new-patient.tsx`, con nascita o anno
  stimato, codice o «senza codice fiscale» e «archiviata». Un nome letto nel
  testo riempie la ricerca, non sceglie. Le schede archiviate si vedono e non si
  scelgono.
- La scheda scelta resta scritta accanto ad «Applica la visita», con la nascita.
- Cambiare scelta toglie subito la scheda precedente e il messaggio che la
  riguardava, svuota il modulo della nuova scheda, interrompe la lettura in
  corso e ne avvia un'altra. Prima di ogni scrittura, della visita o di una
  voce, il browser confronta la scelta usata per la revisione con quella
  corrente e rifiuta se sono diverse.
- Se una voce è già in una scheda, le altre vanno lì. Quando il medico ne aveva
  scelta un'altra, la schermata lo dice.
- Due schede con nome, nascita, codice e stato uguali portano un avviso.
- Un codice fiscale valido nel testo, escluso quello del medico, richiede una
  risposta prima della scelta. «È del paziente» lo usa come codice della visita,
  con l'abbinamento di sempre. «È di un'altra persona» toglie dalla scelta la
  scheda che lo porta. Due codici dichiarati del paziente fermano la visita.
- Le decisioni già segnate sulle voci restano quando il medico passa dalla nuova
  scheda a una esistente e partono con l'applicazione. Se una voce è già in
  scheda possono restare solo scarti: il server li accetta senza altre voci e
  non cambia la versione della scheda. Prima della prima voce li rifiuta.
- «Applica tutte» prende queste visite solo dopo la scelta.

## Nuova scheda da una visita senza codice

- Passa dalla creazione che esiste già: `applyReviewedAgentVisitAndCreatePatient`
  nel browser e `commitAgentVisit` nel server. `newPatient` ammette il codice
  vuoto e un `birthYear` facoltativo. I piani con codice conservano contenuto e
  impronta.
- Senza codice serve la data di nascita o l’anno stimato (`birthError`). La scheda
  nasce con `identifierType: "none"`. Un codice scritto a metà è un errore, non
  una scheda senza codice. Nascita e codice scritti insieme devono coincidere:
  il server confronta la data, il browser anche l’anno stimato.
- Se il medico ha risposto «È del paziente», il browser ferma la creazione quando
  il campo del codice è vuoto o contiene un altro codice.
- Il server non sa se la visita è stata depositata con un codice, perché l’àncora
  è cifrata: è il browser che riserva questa strada alle visite senza codice.
- Un nome intero letto nel testo ha il pulsante «Usa per una nuova scheda», una
  nascita ha il suo. Se la stessa frase o quella prima nominano un familiare o un
  accompagnatore, compare l’avviso e il pulsante manca: il medico scrive a mano.
  Se lo nomina solo la frase dopo, l’avviso compare con le due frasi e il pulsante
  resta, perché a domicilio «La figlia riferisce tosse» segue spesso il nome del
  paziente. «Bambino», «bimbo» e «neonato», anche al plurale, e «porto i gemelli»
  contano solo dopo il nome, se prima non indicano già il paziente. Nulla riempie i
  campi da solo.
- Valgono come accompagnatore anche «accompagno», «accompagna», «assisto»,
  «curatore» e «assistente sociale». Non valgono «si accompagna a», «l’accompagno»
  e il cognome D’Amico.
- Se la nascita è detta nella frase dopo il nome, l’avviso del nome guarda anche la
  frase che la segue: «Sono Anna Verdi. Nata il 3 marzo 1985. Porto la bambina.».
  Vale anche per «Sono nata il…».
- Una nascita con un anno prima del 1850 non si propone. Il controllo sulla scheda
  (`birthError`) non cambia.
- Chi accompagna, nominato in altri modi o più lontano, può essere proposto senza
  avviso: «Visito un neonato. La signora Anna Verdi lo tiene in braccio.». Anche
  «L’accompagno io» non dà avviso, perché si scrive come l’indennità.
- Le schede simili compaiono nella lista della scelta, senza preselezione, e
  fermano la creazione finché il medico non dichiara che è un’altra persona. In
  ogni riga «È questa persona» precede «Apri scheda» e «È un’altra persona» la
  segue: le due scelte opposte non si toccano.
- La scheda ha l’identificativo della visita e nasce nella stessa transazione che
  registra le voci. Un doppio tocco, una seconda finestra o una ripresa trovano la
  scheda già creata. Se la registrazione non riesce, la scheda non resta. Se
  alcune voci restano da decidere, la visita resta legata alla scheda creata.
- Senza risposta il browser ripete una volta la stessa richiesta, e il server
  restituisce la stessa ricevuta. Se neanche la seconda riesce, per qualunque
  motivo, la schermata dice che l’esito è incerto e non che la visita non è stata
  applicata, e il pulsante diventa «Riprova». Ripetere è sicuro: una visita già
  registrata non si registra di nuovo. Vale per ogni visita.
- Quando una visita con un messaggio aperto esce dalla coda, il browser rilegge
  quella cassetta. Se ha voci registrate il messaggio diventa «La visita è già
  registrata nella scheda di …», anche in una finestra che non l’ha registrata.
  Compare come conferma, non come errore. Se è stata scartata o sostituita senza
  voci registrate il messaggio resta com’era.

## Limiti

- Una visita entrata nella scheda sbagliata non si sposta con un comando.
- Una visita depositata con un codice sbagliato non si collega alla scheda che
  ha quello giusto. La schermata lo dice; l’abbinamento manca ancora.
- Il nome si legge solo dopo parole come «signor» o «paziente». I nomi dettati
  senza maiuscole, con particelle minuscole («de Luca») o con un’iniziale
  puntata non si trovano: il medico li scrive.
- Un nome uguale alle sei lettere del codice (cognome e nome di tre lettere,
  anche seguiti da parole di sole vocali), scritto con il cognome per primo in un
  testo che nomina un codice, non si trova: il medico lo scrive.
- I due controlli del punto 6 stanno nel browser che prepara la scrittura, come
  la verifica dell'identità: il server riceve valori cifrati. Le prove sono in
  `lib/agent-visit-item-review.test.ts` e nella spec `e2e/da-decidere.spec.ts`.
- La prima scrittura di una visita va alla scheda che il medico ha davanti. Il
  server non legge il codice fiscale cifrato della cassetta: l'identità resta
  verificata nel browser sbloccato, come per la visita intera (ADR 0190). Il
  server impedisce che le voci successive della stessa visita vadano su una
  scheda diversa.
- Si può applicare una nota o una trascrizione anche senza PDF. Quando
  ci sono PDF, il browser verifica il codice fiscale confermato in ciascuno.
  Per le proposte strutturate valgono ancora i controlli sulla fonte e il
  riscontro con il PDF citato.
- Una voce scartata non si riprende dall'interfaccia. Se serve, il medico la
  inserisce a mano nella scheda; il deposito resta nella cassetta.
- Una ripetizione con un corpo diverso (per esempio una nuova cifratura dello
  stesso valore) riceve un rifiuto, non la ricevuta: la pagina rilegge la
  cassetta e mostra la voce come decisa.
