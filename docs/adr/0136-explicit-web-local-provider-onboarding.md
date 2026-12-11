# ADR 0136: verifica e attivazione locale esplicita dalla Web UI

Data: 2026-09-08. Stato: accettato per implementazione candidata locale.
Issue: WUL-674, WUL-691. Base: `493a6123a`.

## Decisione

Estende il confine CLI-only di [ADR 0122](./0122-local-provider-host-setup.md)
con il servizio host nominato `LocalProviderOnboarding`. La route Web dedicata
è un adapter autenticato di quel servizio; non importa script, shell o control.
I consumer clinici di ADR 0095 restano read-only rispetto al lifecycle.

L'operatore con sessione Web canonica attiva può autorizzare il collegamento
Ollama locale premendo «Verifica e attiva locale». Non occorre una qualifica
clinica dichiarata dal caller; il comando non concede una capability clinica.
Non è esposto a token locali, native, MCP o AIP. Nessun grant host aggiuntivo
è inventato: l'owner Web esistente governa la sessione e la sua revoca.

GET legge stato e revisione senza rete o ammissione. POST accetta soltanto
l'intento fisso `verify_and_activate` e la revisione opaca vista dall'utente.
Richiede origine same-origin, JSON bounded e timeout. Non accetta percorsi,
endpoint, modelli, provider, env, command, onboarding o receipt. Il servizio
risolve la directory dati host e legge solo le impostazioni del binding locale
salvato, con porta allowlisted 11434; impostazioni mancanti non attivano un modello di default.

L'attestor Ollama esistente verifica loopback, versione supportata, modello
installato, assenza di riferimenti remoti e digest del modello caricato. Può
precaricare il modello in RAM senza prompt; non scarica né genera testo.
Timeout e revoca negano il completamento tardivo.

Prima e dopo l'attestazione si autentica la stessa sessione. Un resource port
canonico tiene l'operazione legata all'owner. Il tratto finale è sincrono:
transazione SQLite IMMEDIATE per rileggere il binding, controllo della revisione
lifecycle e della revoca, commit del resource use ancora attivo, quindi CAS
atomico dello store lifecycle. Nessun await o callback esterno interviene tra
questo ultimo controllo e la scrittura. La revoca provider concorrente è
serializzata dal lock/CAS dello store; il lock Web successivo non annulla
retroattivamente un comando già autorizzato e concluso. Un owner indisponibile
o bloccato nega; nessun canale alternativo.

Il record resta `local_model`, `available_unqualified`, con receipt e versione
host. Il recupero da `degraded` richiede lo stesso gesto e nuova attestazione;
`revoked` è terminale e non viene riparato o cancellato. Corruzione, conflitto,
rete indisponibile e modello assente hanno esiti espliciti. La UI rilegge stato
e funzioni dopo il successo. Dopo un salvataggio riuscito della configurazione,
il pannello rilegge automaticamente lo stato senza avviare l’attivazione.
Una versione Ollama non ammessa produce `provider_version_unsupported` con
HTTP 409, versione rilevata e versioni ammesse. La UI indica di aggiornare
MediFlow o installare una versione ammessa. Il servizio irraggiungibile e
quello raggiungibile ma non pronto restano distinti, entrambi con HTTP 503.
La 0.9.0 ammette puntualmente anche la release osservata 0.40.4, mantenendo
la linea 0.32.x e le release 0.33.3 e 0.34.2.
Nessun kill switch, preferenza o fallback cambia.

## Attesa del caricamento a freddo — WUL-694, 16 ottobre 2026

Una prova sul candidato di compatibilità Ollama della PR #548 ha negato
l'attivazione al limite di 30 secondi; un successivo precaricamento esplicito
e la verifica a caldo sono riusciti.
Il solo aumento dell'attesa della pagina non potrebbe evitare quel diniego.
Il budget locale dell'intera verifica passa a 60 secondi; quello della pagina
a 70 secondi. La lettura conserva 10 secondi e il corpo HTTP 5 secondi.
La pagina comunica il nuovo limite e resta annullabile, senza polling o retry.

Il budget comprende attestazione, riautenticazione finale e commit; non è
la durata di una sessione o di un grant. Non cambia le scadenze dell'owner,
i suoi resource-use, lock o revoche. Il commit richiede ancora la medesima
sessione attiva, il resource-use corrente e la stessa revisione del binding e
del lifecycle. La scadenza monotona è verificata anche se il callback del timer
è ritardato. Un risultato dopo 60 secondi o dopo cancellazione non ammette il
provider. Non vengono omessi controlli di versione, località o digest.

La prova reale riguarda il candidato integrato `68d5e688985b`, comprensivo
del supporto Ollama 0.40.5 proposto nella PR #548; non attesta il runtime della
modifica isolata su main e non cambia qui le versioni ammesse. Quel candidato
ha completato l'attivazione HTTP a freddo con `qwen3.5:35b-a3b`:
nessun modello inizialmente caricato,
una sola conferma attraverso il workflow della pagina, senza precaricamento
manuale o retry. Il percorso completo ha richiesto circa 30,3 secondi;
la verifica del server circa 27. Lo stato finale è `available_unqualified`,
con digest invariato. Questa prova non esercita l'intervallo aggiunto oltre
30 secondi, coperto dai test a 55 e 60 secondi. Non include UI renderizzata
o generazione di testo. Il modello caricato dalla prova è stato rilasciato.

## Limiti e alternative

La receipt lifecycle attesta la transizione, non generazione riuscita,
qualificazione clinica o sicurezza assoluta del processo Ollama. I controlli
per operazione dei consumer rimangono obbligatori. La CLI resta indipendente.

Scartati: shell dal Web, ammissione al caricamento pagina, scelta libera del
target nel POST, riattivazione automatica di revocati. Se l'owner canonico non
consente il tratto finale richiesto, mantenere CLI-only e proporre un comando
host con grant specifico; non sostituire l'owner con un booleano client.

## Verifica candidata

Fixture sintetiche per servizio, route e componente montato: prima attivazione,
idempotenza, recupero, modello assente, errore rete, binding/versione cambiati,
owner bloccato e revoca. Lint e typecheck; nessuna build o inferenza live richiesta.
La promozione resta soggetta alla verifica del parent sul tree integrato.


## Compatibilità locale Ollama 0.40.5 — WUL-694, 16 ottobre 2026

La versione 0.40.5 è ammessa puntualmente, conservando le versioni precedenti.
Per la linea 0.40, le versioni vicine non esaminate, le anteprime e i suffissi
build restano negate.
La [release ufficiale](https://github.com/ollama/ollama/releases/tag/v0.40.5)
e il [delta da 0.40.4](https://github.com/ollama/ollama/compare/v0.40.4...v0.40.5)
introducono aggiornamenti dei motori e cambiamenti dei percorsi cloud e
OpenAI-compatible. Il delta non modifica i tipi API usati dall'attestor né
i relativi handler locali; ciò non prova da solo il funzionamento del modello.

Sul Mac, client e daemon installati dichiarano entrambi 0.40.5. Il binario
osservato ha SHA-256 `3501c7c3d9885269fb5b3d141a0a3789e868f6ad15150d4a07b195965be33a5d`
e firma Developer ID valida di Infra Technologies, Inc. Con il modello già
installato `qwen3.5:35b-a3b`, la verifica reale di versione, tags, show,
precaricamento senza prompt e processi caricati ha osservato il medesimo digest
`3460ffeede5453ead027dbd2f821b12ad0aa3de54630971993babdb2165221f7`
e assenza dei marker remoti previsti dal contratto. Non sono stati scaricati modelli.

Restano obbligatori endpoint loopback, riferimento non cloud, località delle
risposte, digest del modello caricato e controlli per operazione. I test coprono
anche marker remoti nei diversi stadi e digest discordante. Questa ammissione
non cambia `available_unqualified` o `observed_not_causal` di
[ADR 0092](./0092-limite-digest-bound-readiness-ai-locale.md), non attribuisce
una garanzia causale al digest e non attesta UI, qualità o ammissione clinica.


La build sorgente `c3ee6f5f10e83664994e98c02ec25b532df84670` ha prodotto,
via HTTP e su un archivio cifrato interamente inventato, proposte valide di
Smart Import e Document Synthesis. Quest'ultima ha attraversato caricamento
cifrato, capture, estrazione locale AnyDoc da PDF testo e preview. Patient
Insight ha rifiutato la prima risposta con `proposal_invalid`; un replay
diagnostico dello stesso prompt e un secondo tentativo HTTP sono riusciti.
Il primo errore non è stato riprodotto e la causa non è stabilita: il successo
successivo non lo risolve. Tutte le proposte osservate conservano zero
scritture e applicazione negata o assente; non sono prove di UI o qualità clinica.

L'attivazione Web a freddo ha rispettato il limite host di 30 secondi e ha
restituito `verification_interrupted` (finestra del client circa 31,2 secondi).
Un precaricamento tecnico esplicito successivo ha richiesto circa 22,3 secondi;
la nuova attivazione completa a caldo circa 2,6 secondi. Le finestre includono
avvio del client e trasporto: non misurano il solo motore. Il precaricamento
manuale non costituisce un percorso utente a freddo riuscito. La pagina offre
rilettura dello stato e nuova conferma, senza retry automatico; il limite
host e tutti i controlli di autorità restano invariati.

## Compatibilità locale Ollama 0.40.6 — WUL-602, 26 ottobre 2026

La versione installata 0.40.6 veniva respinta dopo la sola lettura di
`/api/version`, prima di inviare un prompt. È ora ammessa puntualmente,
conservando le versioni precedenti. Le versioni vicine non esaminate,
le anteprime e i suffissi build della linea 0.40 restano negati.

La prova sintetica usa il binario della distribuzione Ollama 0.40.6,
SHA-256 `69fcb23ae7b95af30b5184998751f6158df84d0071f930670ee5c22db667c2ff`,
e il modello già presente `qwen3.5:35b-a3b`, digest
`3460ffeede5453ead027dbd2f821b12ad0aa3de54630971993babdb2165221f7`.
Un daemon separato su loopback, con rete in uscita limitata a localhost dal
sandbox di macOS, ha superato l'attestazione canonica di versione, tags,
show, precaricamento e processi caricati. L'adapter di produzione ha ripetuto
l'attestazione per operazione e ha restituito il testo sintetico richiesto.
Non sono stati scaricati modelli; modello e daemon sono stati arrestati
al termine della prova.

I test esercitano ammissione puntuale, diniego delle versioni adiacenti e
dei suffissi, marker remoti in ogni stadio e digest discordante, conservando
la copertura 0.40.5. La modifica non cambia controlli di località, autorità,
scadenze o digest. Non promuove `available_unqualified`, non attribuisce una
garanzia causale al digest e non qualifica UI, latenza, qualità delle funzioni
generative o uso clinico. La prova riguarda soltanto questo binario e modello;
una build Homebrew HEAD non è compresa.


## Compatibilità locale Ollama 0.40.16, WUL-840, 13 novembre 2026

Il candidato 8954e9c97 rifiuta Ollama.app 0.40.16 prima di inviare un prompt.
La versione è ora ammessa puntualmente, conservando le precedenti. Restano
negate 0.40.7, 0.40.15, 0.40.17, 0.40.160, anteprime e suffissi build della
0.40.16. Non è ammesso un intervallo 0.40.x.

Sono state lette le note ufficiali delle dieci release da
[0.40.7](https://github.com/ollama/ollama/releases/tag/v0.40.7) a
[0.40.16](https://github.com/ollama/ollama/releases/tag/v0.40.16) e il
[delta completo da 0.40.6](https://github.com/ollama/ollama/compare/v0.40.6...v0.40.16).
Il delta tocca anche i tipi usati dall'attestor: ShowResponse aggiunge
`template_source` e `voices`; non rimuove i campi di località controllati.
Cambiano i metadati safetensors e il context length dei modelli solo voce
in `/api/ps`. Cambiano anche i percorsi cloud: cancellazione delle richieste
remote al distacco del client, decodifica delle risposte web search su
`/api/chat`, instradamento nei launcher e compatibilità Responses/Messages.
Queste modifiche non sono qualificate da questa prova locale.

Sul Mac17,10 con 48 GB, macOS 27.3 build 26C5035r, il binario installato
ha SHA-256 `5c3cf935be8d896433a5caefefc8857bc2bb9e32c77c35e7c3d38b7c5919822f`.
La verifica `codesign --verify --deep --strict` dell'app è riuscita.
Il daemon sulla porta loopback 11434 ha cloud disabilitato, modelli
protetti da scritture e rete limitata a localhost dalla sandbox di macOS.
La sonda TCP verso 192.0.2.1:9, nello stesso contesto sandbox dell'osservatore,
fallisce con EPERM. Nessun modello scaricato.

Il modello già installato `qwen3.5:35b-a3b`, safetensors nvfp4, runner MLX,
ha digest `26025611beeb3fe9e4850b1fdae686bebba7cdfa7f13ddb04955f19872ee022a`.
L'attestazione canonica passa versione, tags, show, precaricamento senza
prompt e processi caricati. La lettura dei tags prima e dopo ogni stadio
mantiene quel digest; il digest nei processi caricati coincide. Show e
precaricamento non espongono da soli un digest causale, restano legati
al nome canonico e alle osservazioni ai confini.
L'adapter di produzione ripete i cinque stadi per l'operazione e restituisce
un testo sintetico non vuoto, con risposta HTTP 200 dal modello canonico.
Nessun marker remoto nelle risposte osservate.

I sei nuovi casi sono rossi sulla base e verdi sulla modifica. I test
conservano le versioni già ammesse e negate, aggiungono i cinque stadi di
località per la 0.40.16 e negano le versioni vicine e i suffissi.
Endpoint loopback, località, digest, autorità e scadenze restano invariati.
La prova riguarda solo questo binario e questo modello. Non promuove
`available_unqualified`, non attribuisce causalità al digest e non qualifica
UI, latenza, qualità clinica o uso clinico. Le misure successive sul prodotto
restano prove distinte.

## Caricamento a freddo con tetto separato, WUL-840, 14 novembre 2026

Le prove del 13 novembre sul Mac17,10 con 48 GB, Ollama.app 0.40.16 e
`qwen3.5:35b-a3b` su disco esterno hanno osservato il caricamento in 31-33
secondi. Il comando CLI di attivazione ha negato l'ammissione dopo 30,38
secondi con `local_attestation_failed`. Il precaricamento tecnico successivo
ha richiesto 32,33 secondi e lo stesso comando a modello residente 0,43
secondi. Il precaricamento manuale non chiude il percorso utente a freddo.

Il solo stadio di precaricamento senza prompt ha ora un tetto di **60
secondi**, applicato nell'attestor condiviso. Il valore coincide con il
budget host Web già esistente: il Web non si restringe. Il precedente
candidato `f30ef1dfa`, con tetto di 45 secondi, negava anche dal Web un
caricamento di 50 secondi che prima poteva completarsi entro il budget host.
Il limite di 30 secondi che causava il difetto era soltanto nel comando CLI.

Il margine rispetto ai 31-33 secondi osservati serve anche per dischi esterni
più lenti, ma non garantisce il caricamento su ogni disco o macchina.
Versione, tags, show e processi caricati conservano ciascuno il limite di
**5 secondi**. Il comando CLI sostituisce il limite globale di 30 secondi
con la somma dei cinque tetti, **80 secondi**. Un singolo stadio non può
usare il tempo riservato agli altri.

Il Web conserva il budget host di **60 secondi**, l'attesa pagina di **70
secondi**, la lettura di 10 secondi e il corpo HTTP di 5 secondi. Prevale
sempre la prima scadenza o cancellazione. Il tempo aggiunto non estende
sessioni, resource-use o autorità. Riautenticazione, scadenza monotona,
revoca, revisione del binding e CAS lifecycle rimangono obbligatori.
Non si introduce un retry o un'ammissione dopo una risposta tardiva.

Restano i cinque stadi, endpoint loopback, versione ammessa, assenza di
marker remoti e confronto del digest caricato con quello installato.
Il precaricamento invia solo modello e `keep_alive`, senza prompt,
`messages`, download o generazione di testo. Il limite riguarda anche i
consumer dell'attestor condiviso, mentre i loro budget più brevi conservano
precedenza. Non cambia l'ammissione puntuale delle versioni né lo stato
`available_unqualified`.

I testi di attesa non cambiano. Il Web comunica «Verifica locale e possibile
caricamento del modello in memoria in corso. La verifica home-base ha un
limite di 60 secondi.», con pulsante «Verifica in corso…» e annullamento.
La GPUI usa lo stesso endpoint Web, mostra «Verifica o rilettura in corso…»
e permette di interrompere il collegamento. Non espone i singoli stadi.

La regressione persistente usa HTTP loopback con ritardi e scadenze scalati
nella stessa proporzione: un caricamento di 32 secondi simulati attraversa
il comando CLI e tutti i cinque stadi. Sulla base il comando nega per il
limite di 30 secondi. La regressione aggiuntiva nega sulla testa
`f30ef1dfa` e ammette sulla correzione un precaricamento di 50 secondi
simulati, sia attraverso il servizio Web con budget host sia dal CLI.
I controesempi negano superamento dei 60 secondi,
trasporto interrotto, cancellazione, digest cambiato e risposta remota,
senza scrittura lifecycle. Un test fissa esattamente i quattro tetti da 5
secondi. I test del servizio e della pagina fissano anche i limiti esatti
di 60 e 70 secondi: il primo resta attivo fino a 59.999 ms e interrompe
a 60.000 ms, la seconda fino a 69.999 ms e interrompe a 70.000 ms.
Queste prove non attestano UI renderizzata, qualità o uso clinico.

La build di produzione `25e07608a` ha completato tre attivazioni HTTP su
archivi sintetici nuovi, senza modello residente prima di ogni prova,
in **36,13 s, 31,69 s e 29,67 s**. Ollama è stato riavviato tra le prove,
senza precaricamento manuale. Le corrispondenti ripetizioni a modello
residente hanno richiesto **0,033 s, 0,026 s e 0,028 s**. Il digest caricato
coincide in tutti i casi con quello sopra documentato per la 0.40.16.
Le prime due prove esercitano anche l'intervallo oltre il vecchio limite
CLI di 30 secondi. Sono prove HTTP del prodotto costruito, senza finestre,
e non attestano l'interazione visiva Web o GPUI.

## Compatibilità locale Ollama 0.40.18, WUL-840, 26 novembre 2026

Ollama.app sul Mac di riferimento si è aggiornato da solo a 0.40.18 e main
`25500ca7b` lo rifiuta con `provider_version_unsupported` prima di inviare
un prompt. La versione è ora ammessa puntualmente, conservando le precedenti.
Restano negate 0.40.17, 0.40.19, 0.40.180, 0.41.0, anteprime e suffissi build
della 0.40.18. Non è ammesso un intervallo 0.40.x.

Sono state lette le note ufficiali di
[0.40.17](https://github.com/ollama/ollama/releases/tag/v0.40.17) e
[0.40.18](https://github.com/ollama/ollama/releases/tag/v0.40.18) e il
[delta da 0.40.16](https://github.com/ollama/ollama/compare/v0.40.16...v0.40.18),
310 file confrontati sugli alberi delle due etichette. In `api/types.go`
cambiano solo gli schemi degli strumenti, che conservano le parole chiave non
modellate; ShowResponse, ListResponse e ProcessResponse non cambiano.
`server/routes.go` cambia il pensiero per i modelli Harmony, gli output
strutturati, gli offset dei media e i ruoli per Inkling 2; `server/sched.go`
il riavvio per context shift; `server/show_safetensors.go` solo i tensori in
modalità verbose. Nessuno di questi file tocca marker remoti, digest o
percorsi cloud. Cambia il default di `OLLAMA_NUM_PARALLEL` da 1 a 0, cioè il
valore del backend: su Apple silicon il server accetta più richieste insieme.
Il resto del delta riguarda soprattutto runner MLX, renderer dei modelli,
llama.cpp, `ollama launch`, `discover`, il middleware Anthropic e la
documentazione cloud. Queste modifiche non sono qualificate da questa prova
locale.

Sul Mac17,10 con 48 GB, macOS 27.3 build 26C5047e, il binario installato ha
SHA-256 `a7064306915e10abe1a5cc4276f0a9495f69f5d7984a80c76f005d21e0871c65`,
firma Developer ID del team 3MU9H2V9Y9; `codesign --verify --deep --strict`
dell'app è riuscita. Il daemon è quello di Ollama.app in uso, ascolta solo su
127.0.0.1:11434, ha `OLLAMA_NO_CLOUD=1` e `disable_ollama_cloud` attivo e
non aveva socket verso l'esterno. Non è stato riavviato: la rete del daemon
non è limitata da una sandbox in questa prova. Comando di attivazione e
osservatore girano in una sandbox di macOS con rete limitata a localhost; la
sonda TCP verso 192.0.2.1:9 fallisce con EPERM. Nessun modello scaricato.

Il modello già installato `qwen3.5:35b-a3b`, safetensors nvfp4, runner MLX,
ha digest `26025611beeb3fe9e4850b1fdae686bebba7cdfa7f13ddb04955f19872ee022a`,
lo stesso della prova 0.40.16. Con la regola di main il comando
`setup:local-provider admit` su una cartella dati sintetica nega con
`local_attestation_failed`, causa `provider_version_unsupported`, e non
precarica il modello. Con la modifica lo stesso comando ammette in 17,3
secondi a freddo, stato `available_unqualified`, senza inferenza.
L'attestazione canonica passa versione, tags, show, precaricamento senza
prompt e processi caricati; i tags letti prima e dopo ogni stadio mantengono
il digest e quello dei processi caricati coincide. ShowResponse espone gli
stessi campi osservati con la 0.40.16. L'adapter di produzione ripete i
cinque stadi per l'operazione e restituisce un testo sintetico non vuoto, con
risposta HTTP 200. Nessun marker remoto nelle risposte osservate.

I sette nuovi casi positivi sono rossi sulla base e verdi sulla modifica; i
casi negativi nuovi passano. La prova riguarda solo questo binario e questo
modello. Non promuove `available_unqualified`, non attribuisce causalità al
digest e non qualifica UI, latenza, richieste parallele, qualità clinica o uso
clinico.

## Intervallo 0.40.x con schema chiuso, WUL-840, 26 novembre 2026

Stato: Accepted, 26 novembre 2026, per decisione di Leonardo. Sostituisce,
per le patch della 0.40 dalla 0.40.16 in su, l'ammissione puntuale delle due
sezioni precedenti.

### Che cosa garantiva la versione esatta

Il controllo dei marker remoti è un elenco di campi noti: `remote_host`,
`remote_model` e i nomi `:cloud`. Vale solo se la versione in uso non ha
aggiunto altri modi di mandare una richiesta fuori dal Mac. La versione esatta
era l'unico segnale che legava le risposte di Ollama a un comportamento già
osservato sul runtime vero: significato dei campi, assenza di instradamenti
remoti diversi da quelli noti, rispetto di `OLLAMA_NO_CLOUD`. Il prezzo è
stato che ogni aggiornamento automatico di Ollama.app spegneva le funzioni
locali fino a una nuova versione di MediFlow: il 13 novembre con la 0.40.16,
il 26 novembre con la 0.40.18.

### Decisione

- Sono ammesse le versioni `0.40.N` con N da 16 in su, senza zeri iniziali,
  anteprime o suffissi build. Restano negate con
  `provider_version_unsupported` le versioni dalla 0.40.7
  alla 0.40.15, la 0.41.0 e successive, `0.40.18-rc0`, `0.40.18+build`,
  `0.40.016`.
- Per queste versioni le risposte di `/api/tags`, `/api/show` e `/api/ps`
  passano da un elenco chiuso di campi
  (`lib/ai-providers/ollama-response-schema.ts`). Un campo fuori elenco nega
  l'attestazione con il codice `provider_field_unknown`, distinto da
  `provider_version_unsupported`. Il dettaglio porta versione, endpoint e
  percorso del campo, per esempio `models[].details.routing` o
  `capabilities[]=cloud`. Il percorso è ripulito e limitato a 120 caratteri.
  La risposta HTTP è 409 come per la versione fuori intervallo. Un campo nuovo in tags o show ferma
  l'attestazione prima del precaricamento.
- I controlli di prima restano tutti, in aggiunta: loopback, modello nei tags
  con digest, marker remoti in tags, show, precaricamento e processi, digest
  dei processi uguale a quello installato. L'adapter ripete l'attestazione a
  ogni operazione, quindi anche lo schema.
- Le versioni già osservate puntualmente, 0.32.x, 0.33.3, 0.34.2, 0.40.4,
  0.40.5 e 0.40.6, restano ammesse come prima, senza schema chiuso.
- `SUPPORTED_OLLAMA_LOCALITY_VERSIONS` diventa
  `0.32.x, 0.33.3, 0.34.2, 0.40.4, 0.40.5, 0.40.6, dalla 0.40.16 in poi nella serie 0.40`:
  è il testo che il medico legge accanto alla versione trovata.

### Da dove viene l'elenco

L'elenco è ricavato dalle strutture con cui Ollama serializza le tre risposte:
`ListResponse` e `ListModelResponse`, `ShowResponse`, `ProcessResponse` e
`ProcessModelResponse`, `ModelDetails`, `Message`, `Tensor`,
`ManifestSummary` in `api/types.go`, `Thinking` e `Capability` in
`types/model/`. Sono identiche fra le etichette
[v0.40.16](https://github.com/ollama/ollama/blob/v0.40.16/api/types.go) e
[v0.40.18](https://github.com/ollama/ollama/blob/v0.40.18/api/types.go).
Le risposte reali registrate, 0.40.16 il 13 novembre e 0.40.18 il 26 novembre
con lo stesso modello `qwen3.5:35b-a3b`, stanno in
`lib/ai-providers/fixtures/ollama/` e usano un sottoinsieme di quei campi.
L'elenco comprende anche i campi dichiarati e non osservati con questo modello
(`system`, `messages`, `projector_info`, `tensors`, `voices`, `manifests`,
`context_length` ed `embedding_length` nei dettagli): esistono nel sorgente
delle versioni ammesse e compaiono con altri modelli o con `verbose`. Non
comprende nulla che non sia in quelle strutture, con un'eccezione:
`remote_host` e `remote_model` nelle voci di `/api/ps`, che
`ProcessModelResponse` non dichiara ma che MediFlow conosce come marker
remoti. Restano ammessi nello schema perché il controllo dei marker li neghi
come `model_not_local`, come prima.

Il campo `template_source` manca in 0.40.6. Compare in 0.40.16 e
0.40.18 e indica da dove proviene il template del modello. L'elenco lo
include perché entrambe le risposte osservate lo usano e il sorgente lo
dichiara come testo, con valori come `renderer_parser`.

### Fino a che profondità guarda il controllo

| Risposta | Oggetti con chiavi chiuse | Mappe aperte |
|---|---|---|
| `/api/tags` | Radice, ogni voce di `models` e relativi `details` | |
| `/api/show` | Radice, `details`, `thinking`, elementi di `messages`, `tensors` e `manifests`. In ogni messaggio il controllo scende in `tool_calls` e nella relativa `function`. | `model_info`, `projector_info` e argomenti delle chiamate a strumenti |
| `/api/ps` | Radice, ogni voce di `models` e relativi `details` | |

Gli elenchi di valori scalari, come `details.families`, `thinking.values`
e `voices`, rifiutano elementi con chiavi annidate. Nei campi scalari
la presenza di un oggetto o elenco nega l'attestazione. I valori di
`capabilities` sono quelli di `types/model/capability.go`: `completion`,
`tools`, `insert`, `vision`, `embedding`, `thinking`, `image`, `audio`,
`decision`, `speech`.

`model_info` e `projector_info` contengono metadati GGUF o safetensors
con chiavi definite dall'architettura del modello. Il codice osservato
della 0.40.18 li restituisce in risposta. In `server/routes.go`
l'instradamento remoto legge invece `RemoteHost` e `RemoteModel` dalla
configurazione del modello, esposta in tags e show attraverso i marker
che l'attestazione già nega. Gli argomenti delle chiamate a strumenti sono
dati del messaggio con chiavi definite dallo strumento. L’attestazione ignora tutte e tre le mappe. Le richieste cliniche
usano l’endpoint loopback attestato e un prompt costruito da MediFlow.

### Che cosa garantisce lo schema chiuso

Una patch ammessa espone in tags, show e ps solo campi di cui è stato letto il
significato nel sorgente delle versioni osservate, più i marker remoti noti.
Ogni campo nuovo nelle parti chiuse ferma l’attestazione e viene
indicato nel dettaglio, anche se appartiene a un modello diverso da quello
richiesto.

### Che cosa resta scoperto

- Un cambiamento che manda dati fuori senza aggiungere campi: un campo
  esistente che cambia significato, un instradamento deciso dal server per un
  modello locale, `OLLAMA_NO_CLOUD` non più rispettato, una telemetria che
  porta il testo. È il rischio dichiarato e accettato con questa decisione.
- La rete in uscita del daemon, che MediFlow non vede, come prima.
- Le risposte di precaricamento e di chat restano fuori dai tre schemi chiusi.
  MediFlow continua a verificarne i marker remoti e il nome del modello.
- Un valore nuovo in un campo noto passa, salvo `capabilities`.

Un workflow settimanale segnala le release nuove di Ollama.
L’ammissione delle versioni resta governata da questa decisione.

### Motivo del limite iniziale alla serie 0.40 (superato il 2 dicembre)

Le strutture delle tre risposte sono le stesse in 0.40.16 e 0.40.18.
Fra 0.40.6 e 0.40.16 si sono aggiunti `template_source` e `voices`. La verifica copre le risposte
della 0.40. L’intervallo si ferma prima della 0.41 perché il cambio di versione minore può cambiare il
contratto delle API o l’instradamento. La 0.41 torna quindi a richiedere
un'osservazione sul runtime vero, con la procedura delle sezioni 0.40.16 e
0.40.18 e un elenco ricavato dal suo sorgente.

### Come si ammette un campo nuovo

Si legge nel sorgente upstream che cosa significa il campo e se partecipa
all'instradamento. Si aggiunge il campo allo schema e si registra la risposta
reale in `lib/ai-providers/fixtures/ollama/`. Se il campo indica un
instradamento remoto, si aggiungono un controllo che lo neghi e il relativo test.

### Prove

- Le risposte reali registrate di 0.40.16 e 0.40.18 attestano il modello
  locale (`ollama-locality-closed-schema.test.ts`).
- Per ciascuna delle due versioni, 22 iniezioni: campo nuovo a ogni
  livello chiuso delle tre risposte, valore nuovo di `capabilities`, tipo
  sbagliato di `details` e `messages`. Tutte negate con
  `provider_field_unknown` e il percorso del campo. Tags e show fermano
  l’attestazione prima del precaricamento.
- 0.40.17, 0.40.19, 0.40.25, 0.40.180 e 0.40.16000 passano con lo schema
  noto. Un campo nuovo nega l’attestazione anche su queste versioni. 0.40.7, 0.40.15, 0.41.0, `0.40.18-rc0`, `0.40.18+build`,
  `0.40.016`, versioni con una nuova riga finale
  e `1.40.18` restano negate prima di leggere tags.
- Le versioni osservate puntualmente restano ammesse anche con un campo in
  più, come prima. I test dei marker remoti passano con le attese esistenti.
- Il codice nuovo arriva alla rotta di onboarding, alla vista e al pannello
  montato con un testo diverso da quello della versione.

## Qualifica dinamica delle versioni stabili di Ollama, 2 dicembre 2026

Dalla 0.40.16 MediFlow applica lo stesso schema chiuso anche quando cambia la
versione minore o maggiore di Ollama. Come nella qualifica di macOS descritta
nell’ADR 0134, registriamo la versione osservata per poter ricostruire la
prova. La decisione del 2 dicembre sostituisce il tetto alla serie 0.40
introdotto il 26 novembre. Per 0.32.x, 0.33.3, 0.34.2 e 0.40.4–0.40.6
resta la regola storica. Tutte le versioni devono avere tre componenti
numeriche senza zeri iniziali, suffissi o caratteri di controllo.

Prima del primo prompt, sul solo endpoint loopback, MediFlow cerca il modello
nel catalogo, ne legge i dettagli e verifica il digest del modello caricato.
Se `show` elenca le varianti, una sola deve risultare selezionata e il suo
digest deve coincidere con quello del catalogo. Quando il server omette
l’elenco, il confronto del digest avviene fra `tags` e `ps`. I marker remoti
negano l’attestazione. Un campo nuovo nelle parti chiuse di `tags`, `show`
o `ps` la ferma con `provider_field_unknown`, anche su una nuova versione
maggiore. Restano i limiti di osservazione della rete e le mappe di metadati
aperte descritti sopra.

Il 2 dicembre la 0.40.19 ha superato l’attestazione con il modello locale
su una porta loopback dedicata. Le tre risposte reali rispettano lo schema
e i digest di catalogo e processo coincidono. I casi 0.41.0 e 1.0.0 sono
prove simulate sui dati registrati. La misura del 29 novembre usava la
0.40.18. Nel confronto dei tempi e della memoria occorre tenere conto del
cambio di runtime. La candidata 0.9.1 conserva il limite alla serie 0.40.

## Risposta di `show` dalla 0.40.20, WUL-840, 11 dicembre 2026

Il [formato della 0.40.20](https://github.com/ollama/ollama/blob/v0.40.20/api/types.go)
aggiunge due campi facoltativi. Lo schema precedente respingeva `licenses`
prima di caricare il modello. Sul Mac di riferimento il problema interessava
13 dei 14 modelli controllati con Ollama 0.40.22.

Dalla 0.40.20 il controllo di `show` ammette questi due campi.

- `licenses` contiene da 1 a 16 testi. Unendoli con un a capo si deve
  ottenere `license`, come nel [server di Ollama](https://github.com/ollama/ollama/blob/v0.40.20/server/routes.go).
- `serving_context_length` è un intero sicuro da 4 al limite di contesto
  dell'architettura dichiarata in `model_info`. Se manca il limite, il
  controllo rifiuta il campo.

Un valore fuori specifica ferma la richiesta con `provider_field_unknown`.
Dalla 0.40.16 alla 0.40.19 entrambi i campi restano sconosciuti. Restano
invariati gli schemi di `tags` e `ps` ed i controlli sulla località del modello.

### Verifica

Sul Mac con macOS 27.3 build `26C60` le 14 risposte di `show` superano il
nuovo controllo. Su una porta locale dedicata abbiamo provato i binari
0.40.19, 0.40.20, 0.40.21 e 0.40.22 con una copia isolata dello stesso
modello GGUF. Il codice precedente accettava solo la 0.40.19. Con la
correzione, per tutte e quattro le versioni coincidono le impronte del
modello in catalogo ed in esecuzione. Il provider di MediFlow ha completato
una richiesta sintetica su ciascuna versione.

`ollama-locality-closed-schema.test.ts` usa le risposte `tags` e `show`
della 0.40.22 e la risposta `ps` della 0.40.18, il cui formato è invariato.
Verifica le versioni precedenti e successive, i limiti dei due campi ed il
rifiuto di valori incoerenti e campi sconosciuti prima del precaricamento.
L'ultima versione osservata nel controllo settimanale è `v0.40.22`.
