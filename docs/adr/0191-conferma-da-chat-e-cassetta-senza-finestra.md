# ADR 0191: Conferma da Codex e cassetta senza finestra

Data: 2026-11-18

Stato: **Accettato** da Leonardo il 18/11/2026. L'accettazione riguarda
il contratto. Le prove di implementazione e la pubblicazione del testo
aggiornato sulla cifratura seguono le condizioni di questo ADR.

## Punto di partenza

L'[ADR 0190](0190-mandato-agenti-e-cassetta-della-visita.md) distingue
il deposito dall'applicazione. CLI e MCP depositano buste cifrate via loopback con
un token associato a un mandato. In `packages/agent-client` il token serve
per il deposito e la ripresa. Il browser sbloccato apre le buste, verifica
l'identità del paziente e prepara i valori per i writer. Su `main` nota,
trascrizione e PDF verificati possono già entrare così (superato
dall'[ADR 0195](0195-materiale-dell-agente-dopo-il-gesto-del-medico.md): ora tutto attende il gesto). Terapie, diagnosi,
prestazioni, esenzioni ed osservazioni attendono il gesto in «In arrivo».
Il percorso Web autentica la sessione e distingue le due fasi, ma il
`POST` di «In arrivo» non verifica oggi una prova nativa del gesto.
Riferimenti: [guida al deposito](../agent-visit.md),
[preparazione Web](../../lib/agent-incoming.ts),
[route di applicazione](../../app/api/agent-mandates/incoming/route.ts),
[writer della visita](../../lib/agent-visit-application.ts).

Le due scelte riguardano l'autorità di conferma e la custodia della chiave.
Si può provare la conferma da chat con MediFlow già sbloccato e decidere
separatamente se la chiave può restare nel servizio senza una finestra aperta.

## 1. Confermare una visita da Codex

### Decisione

Nel plugin «MediFlow Ambulatorio» il medico apre la conferma della singola
visita. MediFlow presenta un riquadro nativo di propria competenza, con
paziente, fonti, differenze rispetto alla scheda ed operazioni da registrare.
Il medico conferma lì con un nuovo gesto di autenticazione macOS.
Dopo l'esito torna alla chat.
Il percorso parte da Codex e conserva un punto di controllo che il modello
non può impersonare. Basta il riquadro temporaneo sul Mac, anche senza una
finestra principale quando è attiva la modalità del punto 2.

La chat può chiedere di aprire quel riquadro e leggere un esito minimale.
Un «Confermo» nel transcript, un tool call, l'origine del frame, la firma
dell'host Codex o un token agente non attestano il gesto. La firma dell'host
può aiutare a riconoscere il software che si connette. Il riquadro e la prova
del gesto appartengono a MediFlow. Il meccanismo segue il confine dell'[ADR
0165](0165-native-chat-access-channel.md), la cui concessione attuale ha un
altro scopo. La compatibilità con il plugin e con il Codex desktop effettivo
va provata. Se manca il percorso fidato, il medico conclude in «In arrivo».

### Che cosa autorizza il gesto

1. MediFlow rilegge la cassetta chiusa, le fonti e lo stato della scheda.
   Costruisce il piano esatto da mostrare e da applicare, senza usare la
   selezione corrente o un nominativo fornito dalla chat. L'àncora dichiarata
   dall'agente non basta. Servono CF verificato nelle fonti, una sola scheda
   esistente e nessun PDF discordante. Il codice fiscale proveniente da
   prescrittori va trattato con lo stesso resolver dell'ADR 0190. Un dubbio
   sull'identità o sulla proposta rinvia a «In arrivo». L'anteprima si rende
   sul dispositivo, fuori da prompt, tool result e metadati del frame.
2. L'autorità locale crea una richiesta con un nonce casuale e una durata
   breve, inizialmente 60 secondi. Congela medico e sessione, dispositivo,
   archivio e generazione, mandato, agente, cassetta e revisione, paziente e
   sua versione. Lega la prova anche all'impronta di una rappresentazione
   canonica del piano e delle fonti mostrate. La prova vale per quella
   singola operazione.
3. Il componente nativo verifica il gesto nel riquadro tramite
   LocalAuthentication. Solo dopo l'esito positivo fa firmare la richiesta
   alla chiave del dispositivo, dedicata e registrata per l'account
   MediFlow. La firma attesta la decisione del componente MediFlow sul
   piano mostrato. La chiave di firma rimane riservata al componente
   firmato. Usa una protezione distinta dall'involucro biometrico del
   punto 2, altrimenti Apple Watch e password non potrebbero completare
   la conferma. L'account macOS è riservato al medico. L'identità clinica
   viene dalla sessione MediFlow e l'autenticazione macOS prova il gesto
   per quella richiesta.
4. La prova arriva direttamente al proprietario della scrittura sul canale
   locale privato. Il writer rilegge ammissione, mandato, pairing, sessione,
   versioni e piano. Una differenza richiede un nuovo riquadro. Il writer
   consuma la prova una sola volta nella transazione SQLite `IMMEDIATE` che
   applica la visita. Elementi, scritture, audit e ricevuta durevole
   confermano insieme. A risposta persa il client legge l'esito con
   l'identificativo della visita (vedi l'aggiornamento del 22/12/2026).
   Duplicazione o modifica della
   richiesta non generano un secondo commit. Chiudere il riquadro o perdere
   il collegamento fidato prima del consumo ritira la richiesta pendente.

Il canale agente resta confinato a loopback e deposito. Restano esclusi
conferme per delega o per lotto da Codex, creazione di pazienti, modifiche
fuori piano, letture cliniche generiche, codici inventati, invio di ricette
o scritture SISS/FSE. Le proposte strutturate richiedono tutte la conferma,
incluse le osservazioni. Il percorso automatico non può cambiare il tipo
di una proposta o riversarla nel diario per evitare la revisione. Nota e
trascrizione restano documentazione della visita senza effetti sui registri
strutturati. La fase con conferma rispetta la precedenza del passaggio
automatico nelle cassette miste. La UI Web mantiene il suo percorso fidato.
Il nuovo ingresso non accetta direttamente `phase: review`, cookie Web o
identità fornite dal modello come prova.

### Autenticazione a coperchio aperto o chiuso

MediFlow usa un nuovo `LAContext` per ciascuna valutazione, con riuso
di Touch ID disattivato. `canEvaluatePolicy` rileva la disponibilità.
Solo un esito positivo di `evaluatePolicy` vale per la conferma.
Al termine il contesto è invalidato. Su macOS 15 e successivi chiede prima
`.deviceOwnerAuthenticationWithBiometricsOrCompanion`. Su macOS 10.15
fino a 14 l'equivalente dell'API è
`.deviceOwnerAuthenticationWithBiometricsOrWatch`, deprecata da macOS 15.
Sono versioni delle API, mentre il supporto MediFlow dipende dalle
configurazioni provate. `.deviceOwnerAuthenticationWithBiometrics`,
disponibile da macOS 10.12.2, copre il solo Touch ID e da sola lascerebbe
scoperto il caso Apple Watch. Disponibilità verificata in `LAContext.h`
dell'SDK macOS 27.3.
[Apple: policy LocalAuthentication](https://developer.apple.com/documentation/localauthentication/lapolicy),
[Apple: biometria o companion](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthenticationwithbiometricsorcompanion),
[Apple: biometria o Watch](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthenticationwithbiometricsorwatch).

- **Touch ID.** Vale il sensore integrato del Mac oppure quello di una
  Magic Keyboard con Touch ID abbinata. Per la tastiera esterna Apple
  richiede Apple silicon. Il modello con porta USB-C richiede almeno
  macOS 15.1, quello con porta Lightning almeno macOS 11.4.
  A coperchio chiuso il sensore da provare è quello della tastiera esterna.
  [Apple: requisiti Touch ID](https://support.apple.com/en-us/102356).
- **Apple Watch.** È un dispositivo associato, con approvazione tramite
  doppio clic del tasto laterale. Il Watch deve avere watchOS 6 o
  successivo per approvare richieste, essere indossato, sbloccato,
  abbinato e vicino. Serve abilitare l'approvazione sul Mac. Apple
  richiede lo stesso Apple Account con autenticazione a due fattori,
  codice sul Watch e Wi-Fi e Bluetooth attivi sul Mac. La sola
  prossimità o lo sblocco del Mac col Watch non valgono come conferma.
  macOS può offrire Watch e Touch ID in parallelo.
  [Apple: approvare richieste con Apple Watch](https://support.apple.com/en-md/guide/mac-help/mchl4f800a42/mac),
  [Apple: policy Watch](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthenticationwithwatch).
- **Password dell'account macOS.** Ultimo ripiego se il primo percorso
  è indisponibile, bloccato o il medico sceglie esplicitamente il ripiego.
  Il riquadro invoca `.deviceOwnerAuthentication`, disponibile da
  macOS 10.11. Il sistema può offrire anche Touch ID o Watch e governa
  il proprio dialogo per la password. MediFlow riceve solo l'esito,
  senza leggere la password o chiedere il PIN MediFlow. Chat, frame
  e strumenti dell'agente non hanno campi per credenziali né possono
  scegliere il ripiego.
  [Apple: policy con password di sistema](https://developer.apple.com/documentation/localauthentication/lapolicy/deviceownerauthentication).

Il ripiego resta nello stesso riquadro e vale solo finché il piano e la
richiesta corrente sono validi. Un annullamento chiude il tentativo senza
aprire un altro dialogo. Se macOS non può mostrare un dialogo fidato, nessun
metodo riesce o la richiesta scade, la cassetta resta in attesa. Il medico
può riprendere da «In arrivo» in MediFlow. Nessuna prova viene emessa.

### Audit e ricevuta

L'audit conserva il medico come autore (`actorType=user` e `recorded_by`
secondo l'[ADR 0183](0183-autore-delle-voci-di-diario.md)), il proponente,
il mandato, il provider dichiarato e l'indicazione di egress del mandato.
Distingue conferma «In arrivo», conferma avviata da Codex con autenticazione
macOS ed applicazione automatica autorizzata dal mandato. Registra riferimento
opaco della conferma e del dispositivo, revisione, fase, esito e conteggio.
Registra la policy invocata. Le policy combinate restituiscono un esito
senza indicare il sensore o il metodo usato. L'audit quindi non attribuisce
un'impronta, un Watch o una password a quel successo.
I rifiuti rilevanti e le revoche hanno eventi locali con motivo codificato,
distinti dagli eventi di applicazione. Niente CF, dettagli clinici, token,
firma, credenziali o dati biometrici nei nuovi eventi. La ricevuta in chat
espone l'identificativo della visita e l'esito descritto
nell'aggiornamento del 22/12/2026. L'audit locale attribuisce l'atto verificato e
conserva il provider dichiarato, dal quale non può dedurre quali dati il
provider abbia effettivamente ricevuto.

### Alternative e costo

- **Gesto in «In arrivo».** È il percorso disponibile ed il ripiego.
  Richiede di spostarsi nella scheda per ogni conferma.
- **Codice breve letto in MediFlow.** Può correlare richiesta e riquadro,
  come nel pairing. Se lo si trascrive in chat il modello può ripeterlo.
  Come prova unica non basta. Un PIN verificato solo da una UI MediFlow
  richiederebbe una decisione e prove proprie per questa operazione.
- **Conferma del solo host chat.** Si può riconsiderare se l'host espone
  una superficie locale verificabile, con gesto umano isolato dal modello
  e prova legata al piano. Una firma generica del dispositivo non
  documenta quel gesto.
- **Riquadro MediFlow con LocalAuthentication.** Scelto per il pilota macOS.
  Consente di vedere il piano autorevole sul dispositivo ed usare la
  firma solo dopo un gesto dedicato.

La stima è di **10–15 giorni di lavoro**. Due o tre per verificare il
raccordo con Codex ed il riquadro, tre o quattro per prova, writer ed audit,
da cinque ad otto per il modello formale e le prove dei quattro percorsi sul Mac.
La stima presuppone un trasporto locale adatto. Se manca, il pilota si ferma alla prova di fattibilità.

### Prove per accettare l'implementazione

- **Empiriche.** Nel vero Codex desktop, su un archivio sintetico,
  provare separatamente il Touch ID integrato a coperchio aperto, il
  Touch ID della Magic Keyboard a coperchio chiuso con monitor esterno,
  il doppio clic sul Watch a coperchio chiuso e senza tastiera
  biometrica, la password nel dialogo di sistema a coperchio chiuso
  con Touch ID e Watch indisponibili. Per ogni percorso registrare configurazione, gesto
  osservato, dati, audit e ricevuta. Senza doppio clic sul Watch e
  senza un altro gesto la visita resta in attesa. Provare anche
  annullamento del dialogo, password errata, nessun metodo disponibile
  e chiusura del riquadro durante il ripiego. Lo stesso
  flusso senza gesto, con testo «Confermo», con l'identità del solo agente,
  con una revisione cambiata, con CF ambiguo o PDF discordante deve lasciare
  invariati i registri. Verificare biometria non disponibile, approvazione
  mattutina riusata, finestra chiusa, revoca, scadenza, retry concorrenti,
  risposta persa e rollback di un writer. Le prove del nuovo ingresso
  partono dalla base senza quel percorso e conservano i positivi di
  «In arrivo» e del solo deposito.
- **Formali.** Modellare anteprima, prova pendente, esito macOS, ripiego
  esplicito, approvazione, consumo, scadenza, revoca e commit concorrente. Verificare che ogni applicazione
  strutturata dal plugin corrisponda a un solo gesto sullo stesso piano e
  alla stessa generazione. Annullamento o diniego macOS non consentono
  consumo, anche con una risposta tardiva. Una variazione di piano, paziente
  o generazione, anche dopo il gesto, invalida la prova. Nessuna scrittura
  senza consumo, audit e ricevuta nello stesso commit. Controllare che, togliendo il
  vincolo di revisione o di consumo, il modello trovi un controesempio.

## 2. Applicare la cassetta senza finestra aperta

### Decisione

Offrire una modalità macOS facoltativa, spenta al primo avvio e disponibile
per un account v3. Dal 25/11/2026 ([ADR 0200](0200-web-standard-launcher-e-ritiro-app-desktop.md))
è un modulo facoltativo del launcher del Mac, spento in partenza, e non blocca
la 0.9.1. Su Windows e Linux è dichiarata assente. Dopo l'abilitazione, il medico avvia la sessione di lavoro
con un Touch ID fresco in MediFlow. Il servizio locale firmato conserva la
master key aperta nella propria memoria per al massimo 8 ore, finché
valgono le condizioni sotto. Chiudere la finestra o il browser lascia
lavorare il servizio. Il mandato resta distinto: si apre come oggi e
definisce operazioni e fornitore. Il servizio può applicare nota,
trascrizione e PDF verificati per un mandato corrente autorizzato
(con l'[ADR 0195](0195-materiale-dell-agente-dopo-il-gesto-del-medico.md) anche questi attendono la conferma). Per le
voci strutturate attende la conferma del punto 1 o il percorso Web già
previsto. Finché la conferma da chat non è implementata e provata, la
modalità senza finestra riguarda il solo passaggio automatico.

L'abilitazione iniziale richiede passphrase v3 e Touch ID nella superficie
nativa firmata. Il servizio apre l'involucro v3 con la passphrase in memoria
e crea un secondo involucro legato a dispositivo, account ed archivio.
Autentica l'account con il verificatore v3 e registra l'abilitazione presso
il proprietario dell'archivio, con la generazione corrente e la versione
della credenziale. Anche il successivo avvio con Touch ID verifica quel
legame. A coperchio chiuso si può usare la Magic Keyboard compatibile.
Apple Watch e password di sistema valgono per la conferma della visita,
senza aprire l'involucro della master key.
La passphrase e la master key aperta non transitano da browser, shell,
MCP o route HTTP verso il servizio. Il Portachiavi locale conserva
l'involucro, vincolato a una chiave privata P-256 generata nella Secure
Enclave e protetta dal set biometrico corrente. Chiave ed involucro sono
vincolati al dispositivo, accessibili solo all'identità firmata prevista
e fuori dalla sincronizzazione. La Secure Enclave protegge la chiave
privata usata per ottenere la chiave di avvolgimento. Dopo l'apertura
l'AES-256 dell'archivio è utilizzabile in RAM dal servizio: è lì che
avvengono decifratura delle buste, verifica dell'identità e preparazione dei
campi protetti per il writer esistente. L'involucro v3 ed il kit rimangono
le vie di sblocco e recupero indipendenti dal dispositivo.
[Apple: chiavi protette dalla Secure Enclave](https://developer.apple.com/documentation/security/protecting-keys-with-the-secure-enclave),
[Apple: controllo sul set biometrico](https://developer.apple.com/documentation/security/secaccesscontrolcreateflags/biometrycurrentset).

Usare un processo per l'utente, senza privilegi amministrativi, distinto
da Codex, MCP e dal server di persistenza. Il servizio legge il minimo
necessario per la cassetta. Riusare resolver, validazioni e writer dell'ADR
0190 con prove di parità tra browser e servizio. L'interfaccia privata verso
il writer ammette solo le due fasi della cassetta ed identifica il peer
firmato e la sessione di lavoro. Trasporta i soli valori del contratto
esistente, con i campi protetti già cifrati. Nessun cookie Web, esecuzione
di codice del plugin, endpoint di decifratura o HTTP/LAN per il nuovo
canale. La firma e i controlli IPC limitano l'uso della chiave tramite
l'interfaccia. Chi ottenesse la master key in memoria potrebbe decifrare
tutti i campi protetti da quella chiave.

### Durata, blocco e revoca

- **Scadenza.** Le 8 ore decorrono dal gesto MediFlow su un orologio
  monotono che comprende la sospensione. Mandato ed agente possono scadere
  prima. Verificare la validità della sessione all'ammissione ed al commit.
  L'attività o la riapertura della finestra non la rinnovano. Ora civile e
  timeout della UI non decidono da soli.
- **Blocco.** L'inattività della scheda può chiudere la sessione Web
  lasciando attiva quella del servizio. Il blocco manuale di MediFlow,
  il blocco schermo, la sospensione, il cambio di utente, il logout e
  l'uscita esplicita da MediFlow terminano la sessione del servizio.
  Al risveglio o dopo un crash o riavvio serve un nuovo gesto MediFlow.
  Lo sblocco di macOS da solo lascia il servizio fermo.
- **Coperchio chiuso.** Se il Mac resta sveglio e sbloccato con monitor
  esterno, chiudere il coperchio lascia attiva la sessione e non rinnova
  il termine delle 8 ore. Il servizio segue lo stato effettivo del Mac.
  Se chiudere il coperchio o scollegare il monitor causa blocco dello
  schermo o sospensione, la sessione termina. Vale la stessa regola per
  uscita, scadenza e revoca a coperchio aperto o chiuso.
  [Apple: uso del monitor esterno a coperchio chiuso](https://support.apple.com/en-us/102501),
  [Apple: sospendere o riattivare il Mac](https://support.apple.com/en-euro/guide/mac-help/mh10330/27/mac/27).
- **Revoca.** Revocare la sessione o disabilitare il dispositivo ritira
  la chiave aperta. Revocare un mandato o il pairing impedisce di
  applicare i relativi depositi. Cambio di passphrase, recupero,
  sostituzione dell'archivio o cambio del set biometrico fanno decadere
  l'abilitazione e richiedono nuova registrazione. Alla chiusura della
  sessione il servizio ritira l'autorità, invalida il contesto biometrico,
  rilascia i riferimenti, azzera i buffer di cui ha controllo e termina il
  processo che detiene la chiave. Disabilitazione e cambio di credenziale
  comportano anche la rimozione dell'involucro locale e della sua chiave
  dedicata. Le regole dell'ADR 0190 continuano a governare il solo deposito
  cifrato. Una revoca locale non è una cancellazione a distanza di un
  portatile rubato offline.
- **Concorrenza.** Il proprietario del commit ordina l'invalidazione della
  sessione e le scritture. Dopo la barriera di revoca nessun nuovo commit
  può passare, compresi i lavori già preparati. Un commit già confermato
  rimane registrato e riconciliabile. L'ammissione richiede stato OS
  corrente e peer vivo, con esito negativo se lo stato manca. La prova
  sul Mac deve misurare la finestra fra evento OS e barriera. Se la
  piattaforma non consente di far valere la scadenza ed il blocco nel
  writer, la modalità rimane spenta.

### Modello di minaccia

| Situazione | Che cosa cambia e che cosa protegge |
| --- | --- |
| Disco copiato o Mac spento | L'involucro locale è legato al dispositivo e richiede biometria. L'involucro v3, il kit e gli artefatti mantengono la rispettiva protezione. FileVault e permessi limitano l'accesso a database, WAL ed eventuali residui. Alcuni dati e metadati SQLite restano leggibili a chi ottiene il file. |
| Altro utente o processo locale | La chiave aperta vive in un processo in più e più a lungo, anche dopo la chiusura del browser. Permessi, firma del peer, Hardened Runtime senza diritto di debug nella build distribuita ed accesso ristretto al Portachiavi riducono la superficie. Il token di deposito non apre il servizio. |
| Dump di memoria, swap o crash | Un dump del processo che decifra può contenere chiave e contenuti. Ridurre copie e vita dei buffer, escludere core dump del servizio e diagnostica con payload, evitare file temporanei in chiaro nel nuovo percorso, richiedere volume cifrato e provare crash e residui. La pulizia dei buffer posseduti non garantisce la cancellazione da ogni copia del sistema. |
| Malware con utente loggato | Un processo ordinario deve essere respinto dal confine IPC. Un malware che controlla il servizio, un processo fidato o il sistema operativo può osservare dati ed usare la chiave aperta. La Secure Enclave protegge il proprio segreto, non la RAM del servizio. |
| Mac rubato acceso | Se è sbloccato con servizio attivo, il passaggio automatico già autorizzato può operare. Un nuovo atto clinico strutturato dal plugin richiede ancora un'autenticazione macOS sul piano mostrato. Chi conosce la password dell'account può usare il ripiego. Il blocco dello schermo chiude la sessione, entro il confine OS descritto sopra. Autolock e FileVault riducono l'esposizione. |

### Backup, recupero ed altre piattaforme

Il [contratto dei dati a riposo](../data-at-rest-matrix.md) conserva il
recupero completo cifrato e l'export portabile con le tutele proprie di
ciascuno. Backup completo, kit corrispondente e chiave di recupero separata
devono bastare su un Mac nuovo o su una piattaforma supportata, senza
Portachiavi precedente. L'involucro dedicato al dispositivo, le chiavi della
Secure Enclave, le sessioni del servizio e le prove pendenti restano
fuori dagli artefatti MediFlow e dalla loro autorità di ripristino.
Le cassette conservano buste e privata avvolta come oggi. Dopo il restore
una nuova generazione ritira autorizzazioni precedenti. Il medico può
rivedere il deposito recuperato ed aprire le fonti, senza rieseguirlo con
vecchi mandati. Riabilitare il servizio richiede passphrase e nuova
registrazione. Togliere l'involucro locale non ruota la master key
dell'archivio e non ritira copie già sottratte.

Windows, Linux, Web ed avvio headless mantengono deposito cifrato e
applicazione dal browser sbloccato. Lo stesso vale su macOS senza
configurazione supportata, con biometria indisponibile o con account PIN
transitorio. Windows Hello, TPM o altri portachiavi richiedono una propria
decisione e prove. Evitare ripieghi con file di chiavi o sblocco con PIN.

### Claim WUL-342/354

L'eccezione approvata riguarda l'ADR 0190 e la custodia dell'[ADR
0143](0143-strong-unlock-credential.md). Cambia la condizione del claim
«master key aperta solo nella memoria del client» ammesso dall'[ADR
0065](0065-intended-purpose-and-claims-guard.md). Per la modalità macOS
si ritira la promessa che solo la scheda sbloccata possa disporre della
chiave e che chiuderla interrompa ogni applicazione. Anche nel profilo
browser va precisato che «Rinnova accesso» può riprendere la CryptoKey
v3 già in memoria di un'altra scheda autorizzata. Riferimenti:
[`security-provider.tsx`](../../components/security-provider.tsx),
[`tab-key-share.ts`](../../lib/security/tab-key-share.ts),
[`unlock-credential.ts`](../../lib/security/unlock-credential.ts).

Leonardo ha approvato la formulazione seguente per il solo profilo Mac.
Si applica dopo le prove di implementazione.

> MediFlow cifra con AES-256-GCM i campi indicati nella matrice dei dati a riposo prima
> della scrittura. Identificativi, alcuni metadati ed alcuni export possono
> essere leggibili. Con lo sblocco v3 l'applicazione usa la chiave aperta in
> memoria. Se attivi la cassetta senza finestra su un Mac compatibile, anche
> il servizio locale MediFlow può usare quella chiave per un massimo di
> 8 ore dopo Touch ID. La sessione termina con blocco dello schermo,
> sospensione, uscita o revoca.
> Il Portachiavi conserva una copia avvolta, vincolata a quel Mac. La
> chiusura della finestra lascia attiva la sessione del servizio.

Restano esclusi la cifratura integrale di SQLite, lo zero-knowledge
sull'intero archivio, la protezione da un sistema compromesso e l'accesso
ininterrotto per 8 ore. Restano da descrivere separatamente il profilo PIN
transitorio, gli export, il recupero completo ed il mandato che autorizza
l'eventuale egress, per cui vedi l'[ADR 0193](0193-egress-clinico-controllato-dal-server.md). Il servizio non estende l'egress né concede nuove
autorità al provider.

Prima di pubblicare la modalità, a prove concluse, allineare ADR 0065,
SECURITY, architettura, matrice ed avviso di abilitazione.
`check:claims` ed il suo self-test bloccano claim pubblici
fuorvianti. `check:never-regress` verifica invarianti minime di trasporto,
avvolgimento, primitive e mancata persistenza di PIN/password nel browser.
Servono inoltre prove sul nuovo confine, perché quei controlli non
attestano la vita della chiave nel servizio.
[Guard dei claim](../../scripts/check-claims-guard.mjs),
[guard delle invarianti](../../scripts/check-never-regress.mjs).

### Alternative e costo

- **Browser sbloccato.** Ha il confine attuale, con meno processi che
  possono accedere alla chiave. Le cassette aspettano quando non c'è
  una scheda in grado di applicarle.
- **Biometria ad ogni visita.** Riduce la durata della chiave aperta.
  Richiede presenza anche per note e PDF ammessi dal mandato.
- **Segreto di cassetta separato.** Potrebbe ridurre l'impatto della
  cattura della chiave. Per popolare i campi protetti occorre comunque
  cambiare il modello delle chiavi o aspettare uno sblocco ordinario.
- **Servizio a tempo con involucro hardware.** Scelto come
  opzione macOS. Riusando la cifratura corrente evita una migrazione dei
  campi, al costo di una finestra di esposizione aggiuntiva. Se questa
  esposizione è inaccettabile, scegliere il browser e lasciare i depositi
  in attesa.

La stima resta di **15–22 giorni di lavoro**, aggiuntivi al punto 1. Da tre a cinque
per custodia e ciclo di vita, cinque a sette per composizione ed autorità
del writer, sette a dieci per prove sul Mac, recupero, modello formale e
testi. La stima esclude porting, redistribuzione delle chiavi e qualifica
clinica.

### Prove per accettare l'implementazione

- **Empiriche.** Sul bundle firmato del Mac target, avviare una sessione
  con Touch ID, chiudere finestra e browser, applicare una cassetta
  sintetica mista. Verificare che entrino solo gli elementi ammessi,
  che il doppio consumer non duplichi e che CF discordante o assente
  blocchi l'applicazione. Sul Mac a monitor esterno provare la chiusura
  del coperchio con sistema sveglio e sbloccato. La stessa sessione
  deve poter applicare il deposito e conservare il suo termine.
  A coperchio chiuso provare blocco dello schermo e sospensione effettiva,
  quindi verificare che il servizio resti fermo dopo risveglio o sblocco.
  Provare la scadenza esatta a 8 ore, spostamento dell'ora, uscita,
  cambio utente, riavvio, revoca e perdita del
  servizio durante preparazione e commit. Misurare la barriera del
  writer al lock. Provare che un peer estraneo è respinto e che tracce,
  buste, file temporanei, dump applicativi e backup controllati non
  contengano le sentinelle attese solo in RAM. Ripristinare un backup su
  un profilo pulito senza il Portachiavi originario, con kit e chiave
  separata. Verificare lettura di dati e cassette, e mancata
  riattivazione dei vecchi grant. Controllare l'attesa nel profilo Web
  senza servizio e su Windows e Linux.
- **Formali.** Comporre gli stati del punto 1 con sessione del servizio
  inattiva, attiva o terminata, due consumer ed una barriera di commit.
  Modellare il passaggio a coperchio chiuso con Mac sveglio separato
  dalla sospensione. Verificare che il primo lasci attiva la sessione
  con lo stesso termine e che la sospensione la ritiri. Modellare perdita
  di eventi, termine a 8 ore, revoca e generazione nuova dopo restore,
  anche in presenza di retry. Verificare che una
  sessione ritirata non rientri in uso senza un nuovo gesto, che
  l'ammissione viva fino al commit e che applicazione ed audit abbiano la
  stessa sorte. Il modello deve trovare controesempi togliendo il
  controllo di generazione o il ritiro al blocco. Le assunzioni sugli
  eventi OS si provano sul bundle, fuori dal modello.

## Aggiornamento del 25/11/2026: ciò che il riquadro lega al piano (WUL-945)

La revisione di sicurezza del 23/11 ha osservato che piano e presentazione
arrivano dalla pagina Web come due oggetti separati e che nessun passaggio
li confronta. La challenge passa a `mediflow.visit-confirmation.v2` e porta,
derivati dall'host e non dalla pagina:

- il codice fiscale della scheda che il piano modifica, letto nell'archivio;
- l'elenco ordinato delle voci del piano, con identificativo e tipo.

La presentazione cifrata per il riquadro indica per ogni proposta lo stesso
identificativo e tipo. Il riquadro apre la presentazione solo se codice
fiscale e voci coincidono con la challenge. Una voce in più, in meno, con
un altro tipo o in un altro ordine, o una scheda con un altro codice fiscale,
chiude il riquadro senza gesto e senza firma, quindi senza scrittura né
ricevuta. Un riquadro che conosce solo la versione 1 rifiuta la challenge
nuova. Il formato della ricevuta e degli eventi d'audit non cambia.

Resta un limite. Testi di nota, trascrizione e PDF, farmaco e posologia,
prestazione e voci, diagnosi ed esenzioni arrivano all'host già cifrati con
la chiave dell'archivio, che vive solo nella pagina sbloccata. Né l'host né
il riquadro possono verificare che il testo mostrato sia quello cifrato nel
piano. Per questi valori la corrispondenza dipende ancora dalla pagina.
Chiuderla richiede una decisione su chi altro può leggere il testo in
chiaro al momento della conferma.

## Aggiornamento del 22/12/2026: l'esito viene dalle decisioni registrate (WUL-973)

La ricevuta viveva in memoria per un minuto e il ripiego cercava il mandato
del deposito. Dopo un riavvio, uno sblocco o una conferma dal Web la chat
riceveva `not_applied` anche per una visita già in scheda.

`agentVisitOutcome` in `lib/agent-visit-application.ts` legge ora le
decisioni per voce già scritte nell'audit. La stessa conta decide lo stato
della visita nel percorso Web. Schema 20 e formato dei depositi restano
invariati. Ogni nuovo evento di una voce tenuta porta un segno: `written` se
la voce è stata scritta, `already_in_record` se era già in scheda. Il campo
`outcome` accompagna `status`:

| `stato` | Significato |
| --- | --- |
| `in_attesa` | Nessuna voce è decisa. Vale anche dopo un riquadro negato o scaduto. |
| `parziale` | Alcune voci sono decise e `restano` le altre. |
| `registrata` | Ogni voce è decisa e almeno una è stata tenuta. |
| `scartata` | Nessuna voce è stata tenuta e nessuna resta da decidere. |
| `sostituita` | Una correzione chiusa ha preso il posto della visita. `da` è il suo identificativo. |
| `incompleta` | Il deposito non è stato completato. Vale anche per una correzione ancora aperta, qualunque sia la decisione sull'originale. |
| `da_verificare` | MediFlow non riconosce la visita per chi la chiede, o non può attribuire un esito a quel riferimento. |

I primi quattro stati portano `registrate`, `giaInScheda`, `corrette`,
`scartate` e `restano`. `registrate` conta le voci tenute che hanno scritto
qualcosa in scheda. `giaInScheda` conta a parte quelle tenute ma già in
scheda, o identiche a un'altra della stessa visita. `registrate`,
`giaInScheda`, `scartate` e `restano` danno insieme le voci depositate.
`corrette` conta le voci che il medico ha
modificato prima di tenerle: il valore valido è quello in scheda, non quello
proposto dalla chat. L'esito descrive la decisione e non le modifiche fatte
dopo in scheda.

Le visite registrate dalle versioni precedenti possono avere voci senza segno.
Se ne manca anche uno solo, l'esito porta `stato` e nessun conteggio: la chat
dice che la visita risulta registrata e di controllare la scheda per le
singole voci. Non c'è alcuna migrazione.

Nella stessa visita due diagnosi con lo stesso codice entrano entrambe in
scheda se descrizione o data differiscono, anche quando il medico le decide in
momenti diversi. Per una diagnosi che c'era prima della visita resta la regola
dell'[ADR 0202](0202-da-decidere-e-decisione-voce-per-voce.md): stesso codice e
sistema significano «Già in scheda».

Due proposte della stessa visita per lo stesso farmaco con dosi diverse
aspettano una scelta e lo dicono: «Due dosi diverse per lo stesso farmaco.»
Finché il medico non ne scarta una, nessuna delle due entra in scheda. Due dosi
sono compatibili solo nei casi seguenti, qualunque sia l'ordine, ed entra in
scheda la più completa:

| Due dosi della stessa visita | Esempio |
| --- | --- |
| Una manca | «5 mg» e nessuna dose |
| Sono uguali a parte maiuscole, spazi e simbolo dei microgrammi | «5 μg», «5 µg» e «5 mcg» |
| Una è l'altra con in più quando si prende o una sola unità | «5 mg» e «5 mg/die», «5 mg» e «1 cp 5 mg» |

Una dose scritta che MediFlow non sa leggere, come «10 mgx2», «1/2 cp» o «5 mg a
scalare», non equivale a nessun'altra. La dose nel nome del farmaco vale solo se
la terapia registrata non ne ha una propria: «1 cp/die» di una confezione da
5 mg equivale a 5 mg, «1/2 cp» no. Il confronto con la scheda segue la stessa
regola.

Una terapia con lo stesso farmaco, la stessa dose e lo stesso stato è già in
scheda, anche se è «Da verificare»; se è conclusa conta anche la data di inizio.
Una proposta «Da verificare» per una terapia in corso, in scheda o nella stessa
visita, aspetta il medico: «Questa terapia è già in corso. Scegli «In corso» o
scarta la proposta.»

Una voce si salta come già in scheda solo se il medico l'ha vista così prima di
premere. Se nel frattempo è cambiata, in un senso o nell'altro, di quella
visita non si applica nulla: «La scheda è cambiata. Rileggi la visita.» Diagnosi,
allergie ed esenzioni sono cifrate e le confronta la pagina sbloccata; il server
controlla la versione della scheda e rifiuta una voce senza contenuto quando il
campo corrispondente è vuoto. Le terapie non cambiano la versione della scheda:
le confronta il server, che riceve dalla pagina il segno `inRecord`.

Il piano porta `planVersion`, obbligatorio. Una pagina rimasta aperta durante
l'aggiornamento prepara un piano senza quel segno: il server lo rifiuta senza
scrivere, dal Web e dal riquadro nativo, e la visita resta da decidere. Basta
ricaricare la pagina. Chi cambia il significato delle voci del piano aumenta il
numero. Le decisioni su una voce sola non portano il segno.

Una correzione aperta non può più chiudersi se l'originale ha voci registrate
o è stato scartato per intero. Se il medico ne ha scartato singole voci, anche
tutte, senza registrarne alcuna, la correzione può ancora chiudersi: l'originale
passa a `sostituita` e la correzione arriva in «Da decidere».

- **Riferimento.** La richiesta di conferma restituisce l'identificativo
  della visita. Il codice legato alla prova nativa resta fra server, pagina
  Web e riquadro. Un riferimento emesso prima di questo aggiornamento si
  risolve solo se l'audit contiene già l'applicazione o il diniego.
  L'applicazione vale solo con la prova completa della propria scrittura. Dopo
  un diniego il riferimento resta `in_attesa` finché nessuna voce è decisa, poi
  diventa `da_verificare`. Lo stesso vale per un riferimento usato più volte o
  uguale all'identificativo di una visita. Se la visita è `sostituita` o
  `incompleta`, lo dice solo il suo identificativo: il riferimento di una
  conferma, applicata o negata, risponde `da_verificare`.
- **Chi legge.** Lo stesso medico e lo stesso agente del deposito, nella
  stessa generazione dell'archivio e con un mandato corrente. Il mandato del
  deposito non conta, perché cambia a ogni sblocco. Visita inesistente, di un
  altro agente, di un altro medico o di un'altra generazione ricevono la
  stessa risposta.
- **Quali decisioni contano.** Solo quelle che l'audit lega al mandato del
  deposito, valido per una sola generazione dell'archivio. Dopo il
  ripristino di una copia le decisioni precedenti restano nell'audit, ma non
  descrivono un nuovo deposito con gli stessi identificativi. «Da decidere»
  segue la stessa regola.
- **Identificativi.** Deposito, lettura e decisioni accettano lo stesso
  formato: 32 cifre esadecimali in cinque gruppi, senza vincoli sulla
  versione dell'UUID.
- **Limite noto.** Un riferimento altrui e uno inesistente ricevono lo stesso
  corpo, ma i tempi di risposta differiscono di circa 0,27 ms.
- **Limiti accettati.** Chi altera il file dell'archivio accorciando una
  cassetta può far risultare completa una visita parziale. Gli elenchi cifrati
  li controlla la pagina: una richiesta scritta a mano con la sessione del
  medico può farli discordare, mentre agente e rete ricevono 403. Di due dosi
  diverse nella stessa visita il medico ne scarta una.
- **Che cosa riceve.** Stato, conteggi e identificativi che l'agente possiede
  già. Mai paziente, tipo delle voci, motivi o dati clinici.
- **Riquadro.** Si apre solo per una visita `in_attesa` e con il mandato del
  deposito ancora valido. La richiesta si ritira e libera il posto se la
  visita risulta decisa, anche in parte, se il mandato è revocato o scaduto o
  se l'agente è scollegato. Il controllo avviene quando un agente legge un
  esito o chiede una conferma e quando una pagina Web sbloccata cerca nuove
  richieste, cioè ogni 5 o 15 secondi se è visibile. La richiesta scade
  comunque dopo un minuto. Prima del controllo il riquadro può restare aperto
  anche se la visita è già decisa: la sua conferma viene rifiutata.
- **Cassetta illeggibile.** Una cassetta con struttura alterata libera il posto
  del riquadro e non ferma le altre visite. Chi chiede il suo esito riceve
  l'errore generico del canale, senza dettagli.
- **Client già installati.** `status` conserva i quattro valori. `applied`
  vale solo se ogni voce è stata tenuta senza correzioni e ha il suo segno,
  `not_applied` solo se la visita è scartata. Gli altri casi rispondono
  `waiting` o `unavailable`.

## Aggiornamento del 23/12/2026 · Lettura dalla chat (WUL-973)

Il client verifica il riferimento richiesto, i quattro valori di `status` e
la forma di `outcome`. Se manca il campo, la chat dice «Chiudi e riapri
MediFlow». Se il campo è presente e non valido, il client segnala un errore.
Solo una risposta esplicita di MediFlow può dare `da_verificare`.

Il comando `esito-conferma` usa il `visitId` della ricevuta di deposito e
restituisce solo `status`, lo stato della visita e i conteggi disponibili.
Il riferimento e l'identificativo della sostituzione restano nel client.
Il client tiene in memoria il mandato ritirato per questa lettura e lascia
intatti i file delle credenziali e la ricevuta di `deposita`.
Il server MCP generico che chiedeva
il codice fiscale al modello è stato rimosso. Il plugin Ambulatorio ha un
proprio server.
