# Come è sviluppato MediFlow: sviluppo assistito e consumi

MediFlow lo progetto e lo dirigo io. Agli agenti Codex e Claude Code affido gran parte della scrittura del codice, seguendo le mie istruzioni. Questa pagina spiega come divido il lavoro e raccoglie i consumi attribuiti al progetto.

## Che cosa significa «assistito»

Ogni modifica passa per gli stessi passaggi. La tabella indica chi li compie.

| Passaggio | Chi lo compie | Dove si vede |
| :-- | :-- | :-- |
| **Intento**: quale problema risolvere e per chi | Leonardo | Issue, [PRODUCT.md](../PRODUCT.md) |
| **Pianificazione ed architettura**: confini, dati, sicurezza, contratti | Leonardo, con agenti che propongono alternative | [ADR](./adr/), [ARCHITECTURE.md](../ARCHITECTURE.md) |
| **Scrittura del codice e dei test** | Agenti di coding | Commit con riga `Co-Authored-By`, PR con modello e strumento |
| **Prove richieste per accettare la modifica** | Leonardo le stabilisce, agenti e CI le eseguono | Sezioni «Prove» e «Non verificato» di ogni PR, workflow CI |
| **Accettazione e merge** | Leonardo | Storia delle PR su GitHub |
| **Release e comunicazione** | Leonardo | [Note di versione](../CHANGELOG.md), sito |

Nessun passaggio di decisione è delegato in modo implicito. Quando Leonardo
autorizza per una sessione di lavoro un agente coordinatore ad eseguire il
merge, lo fa a condizioni scritte: controlli obbligatori verdi, nessun
commento di review aperto e verifica locale eseguita. Fuori da queste
condizioni il merge resta suo.

«Assistito» non significa che una persona abbia letto ogni riga. Significa che
una persona ha deciso che cosa costruire, come doveva funzionare e con quali
prove accettarlo, e che ogni prova è nel repository e si può rieseguire.
Quello che non è provato è dichiarato come tale, per esempio nei
[limiti noti](./known-limitations.md).

## Principi dell'autore

Sono le regole che gli agenti ricevono a ogni sessione di lavoro su MediFlow,
riassunte. Le istruzioni personali complete restano fuori dalla repository.

- **Prima l'intento, poi il codice.** Ogni cambiamento non banale nasce da un
  problema scritto e, se tocca confini di dati o sicurezza, da un ADR.
- **Si accetta ciò che è provato.** Una modifica si accetta per il comportamento
  osservabile: test che falliscono prima e passano dopo, riproduzioni, dati e
  ambienti realistici. Un controllo che non è stato fatto si dichiara.
- **Un problema per PR**, con un diff che lasci riconoscere lo scopo.
- **Locale prima di tutto.** Niente invii al cloud non richiesti e documentati;
  niente dati reali di pazienti nel repository.
- **Il medico deve capire.** Etichette, azioni e conseguenze si leggono senza
  la spiegazione di uno sviluppatore ([DESIGN.md](../DESIGN.md)).
- **Il modello più semplice.** Fra due soluzioni corrette si sceglie la più
  semplice, e una complessità in più va giustificata.

## Attribuzione

- **Agli agenti:** ogni commit scritto con un agente porta la riga
  `Co-Authored-By` con il modello, ed ogni PR si chiude con modello e strumento
  usati. La regola vale dal 6 novembre 2026, quindi i commit precedenti non la
  rispettano sempre.
- **Ad altri autori:** idee, design e codice presi o adattati da altri progetti
  sono riconosciuti in [CREDITS.md](../CREDITS.md) con fonte e licenza. Un agente
  che riusa materiale altrui deve dichiararlo nella PR, come qualunque
  contributore.
- **Ai controlli:** le review automatiche e i test non sostituiscono le
  decisioni sopra. Lo sviluppo assistito non attiva servizi AI nel gestionale
  e non dimostra qualità o validazione clinica.

## Consumi dello sviluppo

Lo storico dei token accompagna ogni release: mostra quanto contesto i modelli
hanno elaborato per costruire MediFlow, per provider, modello ed effort. I
[crediti](../CREDITS.md#sviluppo-assistito) riconoscono gli strumenti impiegati.

![Storico dei token per provider, modello ed effort registrato; serie e limiti spiegati nelle tabelle seguenti](../screenshots/token-models.svg)

### Modelli nelle verifiche di sicurezza

La [tabella per modello](#storico-mensile-completo-per-modello) riporta i totali di `claude-mythos-5-2` e `gpt-daybreak-blue-latest`, cache inclusa. I [dati](./data/development-usage.json) coprono solo le sessioni attribuite a MediFlow. Non permettono di isolare i consumi di una release o di una singola verifica.

Il [Cyber Verification Program di Anthropic](https://www.anthropic.com/news/cyber-verification-program) dà accesso a capacità avanzate di sicurezza ad organizzazioni verificate, tra cui l'accesso a [Claude Mythos 5.2](https://www.anthropic.com/claude/mythos). [Daybreak Blue](https://help.openai.com/en/articles/20001258-openai-daybreak-trusted-access-for-cyber-overview) è un livello di accesso del programma OpenAI per attività difensive autorizzate, con meno rifiuti sui modelli supportati. `gpt-daybreak-blue-latest` è l'identificatore registrato nello storico. Le fonti pubbliche non ne attestano il modello sottostante.

## Come leggere il grafico

- **Perimetro:** solo registrazioni associate alle checkout verificate di
  MediFlow e alle loro sottocartelle. Altri progetti e attribuzioni incerte
  sono esclusi. È un’attribuzione tecnica per repository e directory di lavoro,
  non una classificazione del contenuto delle conversazioni: una chat mista
  nella checkout può includere attività accessorie. Nessuna ripartizione per
  release, PR o commit e nessuna stima proporzionale dei consumi mancanti.
- **Token:** contesto elaborato, con la cache inclusa. Non sono una misura di
  spesa, quota dell’abbonamento, codice prodotto o qualità. Il testo riutilizzato
  può essere conteggiato a ogni elaborazione: non sono parole uniche.
- **Provider:** dedotto dall’identificatore registrato: `gpt-*` e
  `codex-auto-review` → OpenAI; `claude-*` → Anthropic. Gli altri restano
  “Non determinato”. Questa classificazione non verifica endpoint, fatturazione
  o sede di esecuzione. Gli alias, come `gpt-reserve` o `chatgpt-web/*`,
  non identificano necessariamente il modello effettivamente eseguito.
- **Ambiente:** Codex e Claude Code indicano chi registra il consumo, non il
  provider del modello. I record OpenAI dentro Claude Code rimangono in
  quell’ambiente ma sono classificati OpenAI nel grafico per provider.
- **Effort:** livello di ragionamento registrato nel contesto della risposta,
  non una misura dello sforzo realmente impiegato o della qualità. `none`
  sarebbe un valore registrato; “Non registrato” indica invece un dato mancante.
  I livelli di modelli diversi non sono prestazioni equivalenti.

## Fonti, copertura e limiti

Lo snapshot del **27 settembre 2026** applica lo stesso confine MediFlow a
tutte le serie. Le checkout sono riconosciute tramite l’origine Git di
MediFlow registrata nei metadati delle sessioni, incluso il precedente repository
del progetto, oppure tramite il registro Git corrente delle worktree.
Il confronto usa percorsi normalizzati e confini di directory, non una ricerca
del nome “MediFlow”. I percorsi privati non vengono pubblicati. Checkout eliminate
senza una provenienza verificabile e registrazioni non attribuibili restano escluse.

- **Codex:** aggregati per directory sorgente di **CodexBar 0.60.3**, con una
  finestra richiesta di 365 giorni. Le sorgenti vengono filtrate prima di sommare
  giorni e modelli; ogni sorgente entra una sola volta. Sono conservate le date
  giornaliere della fonte.
- **Claude Code:** record locali delle risposte con directory di lavoro
  verificata. Lo snapshot CodexBar non forniva una suddivisione per progetto
  utilizzabile per questo ambiente: il suo totale generale è quindi escluso.
  I record sono deduplicati per identificatore della risposta, anche fra file,
  verificando anche l’identificatore della richiesta quando presente.
  Quando più aggiornamenti della stessa risposta riportano contatori crescenti,
  si conserva l’ultimo; record senza identità, sintetici o incoerenti sono esclusi.
  Si sommano input, output, cache letta e cache creata, una volta ciascuno;
  i dettagli annidati della cache non si aggiungono nuovamente. Date in Europe/Rome.

La raccolta si ferma al **27 settembre 2026, 14:38:12 UTC**. Il grafico raggruppa
i dati per mese. Le somme giornaliere e per modello riconciliano con i totali
di ciascun ambiente. **La copertura è parziale per entrambi:** una somma
riconciliata non dimostra completezza storica. Giorni senza record non provano
assenza di attività.
Non è attestata l’esclusività contabile tra ambienti che possono delegare
lavoro l’uno all’altro: il totale descrive registrazioni, non consumo fatturato.

Lo storico principale non espone l’effort. Il terzo grafico usa perciò
una **serie distinta e parziale**: soltanto record individuali di utilizzo
Codex, deduplicati per identificatore di risposta, appartenenti alla rispettiva
chat MediFlow e associati al contesto dello stesso turno disponibile prima della risposta.
La raccolta si ferma all’istante dello snapshot CodexBar di Codex. Somma input e output; non
aggiunge di nuovo cache o reasoning già inclusi. Le date sono in Europe/Rome.
Non usa contatori cumulativi né distribuisce proporzionalmente token a un effort.
Il numero di file MediFlow indicizzati ma mancanti è riportato sotto. Eventuali metadati
di modello/effort mancanti restano sconosciuti.

**La serie effort non va sommata allo storico principale, né usata per suddividerlo.**
Copertura e metodo sono diversi; non viene ricostruito un effort per Claude
Code o per il resto dello storico. I vecchi snapshot pubblicati nella storia
Git restano fotografie delle rispettive fonti. Lo snapshot precedente includeva
tutti i progetti locali: la riduzione dei totali riflette il nuovo filtro e il
metodo di raccolta, non una riduzione retroattiva del lavoro svolto.

## Riproducibilità e riservatezza

Il [dataset pubblico](./data/development-usage.json) contiene solo date,
ambiente, provider dedotto, identificatore modello, effort registrato e conteggi,
oltre ai metadati aggregati della fonte. Non contiene prompt, messaggi, titoli,
identificatori di chat, percorsi locali, credenziali o dati clinici.
La raccolta dei log e la preparazione degli aggregati restano locali.

Il generatore incluso nella repository legge esclusivamente questo dataset,
senza cercare sessioni personali né chiamare servizi esterni:

```bash
npm run build:usage-dashboard
npm run check:usage-dashboard
```

Il primo comando rigenera SVG e tabelle; il secondo controlla che corrispondano
al dataset. La CI esegue questo controllo e le sue prove sintetiche a ogni PR.
La validazione richiede il perimetro MediFlow ed esclusione delle attribuzioni
incerte; rifiuta campi extra, duplicati, somme incoerenti e
nuovi identificatori di modello non ancora riesaminati. Per aggiornare i dati,
verificare localmente l’attribuzione delle sorgenti prima di pubblicare un nuovo
snapshot aggregato con data, fonte e copertura esplicite. La CI verifica il
dataset pubblico e la sua rappresentazione; non può attestare i log privati.

### Come si aggiorna

Dal 28 settembre lo snapshot viene esteso dai record locali con
`npm run collect:development-usage`, poi si rigenerano tabelle e SVG con
`npm run build:usage-dashboard`. All’ultimo dataset si aggiungono i giorni
successivi fino alla mezzanotte più recente, nel fuso di Roma. Così i
conteggi già pubblicati restano leggibili anche quando i log locali non sono più
disponibili. La copertura dei nuovi giorni dipende dai log presenti.
La [procedura di release](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/releases/development-usage.md) descrive fonti,
esclusioni, controlli ed ordine dei commit prima del tag. La raccolta include
le sessioni T3 Code registrate dai rispettivi harness con cwd attribuibile.

## Conteggi esatti

<!-- usage-dashboard:start -->

Snapshot: **2026-12-10**. Token registrati nelle checkout verificate di **MediFlow: 57.970.274.459**. Altri progetti e attribuzioni incerte esclusi.

| Ambiente che registra | Fonte | Periodo disponibile | Token | Cache letta (inclusa) | Copertura |
| :-- | :-- | :-- | --: | --: | :-- |
| Codex | Codex local token records + historical CodexBar 0.60.3 | 2026-02-02 → 2026-12-06 | 42.967.822.127 | 41.588.296.815 | Parziale |
| Claude Code | Claude Code local response records | 2026-07-02 → 2026-12-09 | 15.002.452.332 | 14.717.737.491 | Parziale |

### Storico mensile per provider

| Provider dedotto | 2026-02 | 2026-03 | 2026-04 | 2026-05 | 2026-06 | 2026-07 | 2026-08 | 2026-09 | 2026-10 | 2026-11 | 2026-12 | Totale |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| OpenAI | 392.724.553 | 1.143.437.723 | 1.300.702.147 | 1.650.113.993 | 327.263.594 | 4.848.219.908 | 10.701.770.867 | 8.317.602.702 | 4.706.851.250 | 7.363.485.730 | 2.277.922.632 | 43.030.095.099 |
| Anthropic | 0 | 0 | 0 | 0 | 0 | 713.927.967 | 15.445.581 | 0 | 2.435.537.918 | 9.921.107.262 | 1.854.160.632 | 14.940.179.360 |

### Storico mensile completo per modello

Valori zero indicano assenza di token registrati, non prova di mancato utilizzo. L’ultimo mese è parziale.

| Identificatore modello | 2026-02 | 2026-03 | 2026-04 | 2026-05 | 2026-06 | 2026-07 | 2026-08 | 2026-09 | 2026-10 | 2026-11 | 2026-12 | Totale |
| :-- | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: | --: |
| gpt-5.6-sol | 0 | 0 | 0 | 0 | 0 | 3.643.888.650 | 4.535.268.418 | 4.032.171.592 | 0 | 0 | 0 | 12.211.328.660 |
| claude-opus-5-5 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2.413.246.014 | 7.148.393.220 | 1.351.227.768 | 10.912.867.002 |
| gpt-6.1-sol | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 3.776.228.101 | 2.953.476.869 | 0 | 6.729.704.970 |
| gpt-5.6-luna | 0 | 0 | 0 | 0 | 0 | 36.160.075 | 4.360.662.683 | 222.688.256 | 0 | 0 | 0 | 4.619.511.014 |
| gpt-6.2-sol | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2.813.394.519 | 1.204.726.385 | 4.018.120.904 |
| gpt-6-astra | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2.933.011.101 | 695.517.009 | 177.975.172 | 0 | 3.806.503.282 |
| gpt-5.6-terra | 0 | 0 | 0 | 0 | 0 | 678.987.477 | 1.689.514.162 | 426.875.063 | 0 | 0 | 0 | 2.795.376.702 |
| gpt-5.5 | 0 | 0 | 166.706.103 | 1.649.938.188 | 327.263.594 | 489.183.706 | 0 | 0 | 0 | 0 | 0 | 2.633.091.591 |
| claude-fable-5-2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 1.794.309.416 | 448.144.112 | 2.242.453.528 |
| gpt-5.4 | 0 | 1.091.585.133 | 1.124.469.068 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 2.216.054.201 |
| gpt-6.2-astra | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 820.149.573 | 1.019.134.735 | 1.839.284.308 |
| claude-mythos-5-2 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 967.209.319 | 0 | 967.209.319 |
| gpt-6.1-terra | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 186.496.501 | 556.759.464 | 11.002.419 | 754.258.384 |
| claude-fable-5 | 0 | 0 | 0 | 0 | 0 | 682.998.672 | 0 | 0 | 0 | 0 | 0 | 682.998.672 |
| gpt-6-sol | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 537.845.199 | 0 | 0 | 0 | 537.845.199 |
| gpt-5.3-codex | 303.266.404 | 51.642.499 | 9.526.976 | 175.805 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 364.611.684 |
| gpt-daybreak-blue-latest | 0 | 0 | 0 | 0 | 0 | 0 | 116.325.604 | 38.563.477 | 48.609.639 | 41.730.133 | 43.059.093 | 288.287.946 |
| gpt-6-luna | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 126.448.014 | 0 | 0 | 0 | 126.448.014 |
| claude-sonnet-5-5 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 21.384.143 | 4.673.509 | 54.677.782 | 80.735.434 |
| gpt-5.2-codex | 78.566.024 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 78.566.024 |
| claude-opus-4-8 | 0 | 0 | 0 | 0 | 0 | 21.305.602 | 0 | 0 | 0 | 0 | 0 | 21.305.602 |
| claude-sonnet-5 | 0 | 0 | 0 | 0 | 0 | 9.623.693 | 8.861.454 | 0 | 0 | 0 | 0 | 18.485.147 |
| gpt-5.2 | 10.892.125 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 10.892.125 |
| claude-haiku-5-5 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 907.761 | 6.521.798 | 110.970 | 7.540.529 |
| claude-opus-5 | 0 | 0 | 0 | 0 | 0 | 0 | 6.584.127 | 0 | 0 | 0 | 0 | 6.584.127 |
| gpt-5.3-codex-spark | 0 | 210.091 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 0 | 210.091 |

### Provider, modello ed effort registrato

Serie separata: **2026-09-03 → 2026-12-06**, **17.966.162.355 token** in **109.585 risposte**. 130 file indicizzati non erano disponibili: la copertura non è completa.

| Provider dedotto | Identificatore modello | Effort registrato | Token |
| :-- | :-- | :-- | --: |
| OpenAI | gpt-6.1-sol | xhigh | 2.743.426.269 |
| OpenAI | gpt-6-astra | ultra | 2.191.566.524 |
| OpenAI | gpt-6.2-sol | medium | 2.107.492.446 |
| OpenAI | gpt-6.1-sol | high | 1.358.309.863 |
| OpenAI | gpt-6.2-sol | xhigh | 1.198.473.478 |
| OpenAI | gpt-5.6-sol | ultra | 982.521.161 |
| OpenAI | gpt-6.2-astra | xhigh | 811.730.965 |
| OpenAI | gpt-6-astra | medium | 771.521.299 |
| OpenAI | gpt-6.2-sol | high | 667.051.377 |
| OpenAI | gpt-6.2-astra | max | 618.913.840 |
| OpenAI | gpt-5.6-sol | medium | 611.967.864 |
| OpenAI | gpt-6-sol | medium | 558.849.533 |
| OpenAI | gpt-6-astra | max | 484.405.483 |
| OpenAI | gpt-5.6-terra | medium | 436.645.403 |
| OpenAI | gpt-6.1-terra | max | 430.302.963 |
| OpenAI | gpt-6.2-astra | high | 408.490.665 |
| OpenAI | gpt-6-astra | xhigh | 179.589.720 |
| OpenAI | gpt-5.6-luna | max | 175.251.858 |
| OpenAI | gpt-6-astra | low | 175.076.068 |
| OpenAI | gpt-5.6-sol | xhigh | 162.693.375 |
| OpenAI | gpt-6-luna | medium | 136.135.783 |
| OpenAI | gpt-6.1-sol | max | 124.015.193 |
| OpenAI | gpt-daybreak-blue-latest | high | 118.683.692 |
| Non determinato | chatgpt-web/pro | ultra | 106.373.221 |
| OpenAI | gpt-6.1-terra | xhigh | 97.856.545 |
| OpenAI | gpt-daybreak-blue-latest | xhigh | 90.476.076 |
| OpenAI | gpt-6.1-terra | high | 71.793.938 |
| OpenAI | gpt-5.6-luna | medium | 38.184.213 |
| OpenAI | gpt-6.1-sol | medium | 36.081.164 |
| OpenAI | gpt-6.2-sol | max | 28.698.584 |
| OpenAI | gpt-6-astra | high | 15.802.168 |
| OpenAI | codex-auto-review | low | 12.512.044 |
| OpenAI | gpt-6.1-terra | low | 11.110.729 |
| Non determinato | unknown | Non registrato | 1.647.964 |
| OpenAI | gpt-5.6-sol | low | 1.340.439 |
| OpenAI | gpt-6.1-terra | medium | 1.021.610 |
| OpenAI | gpt-6.2-astra | medium | 148.838 |

<!-- usage-dashboard:end -->
