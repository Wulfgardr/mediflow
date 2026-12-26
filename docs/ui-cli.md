# Collaudo dell’interfaccia da terminale

La CLI avvia una postazione sintetica per ogni esecuzione. Legge un’azione JSON per riga da un file con `--file` oppure da stdin. Ogni riga produce un esito JSON. Inizia con `discover`, leggi il risultato e invia la prossima azione nella stessa sessione. Concludi con EOF. Un’azione fallita chiude la postazione e restituisce codice 1.

## Web

Servono Node 24, le dipendenze npm del repository e Google Chrome aggiornato. Usa una build standalone di MediFlow prodotta da una checkout fidata, con asset statici e manifesto di identità. La cartella indicata da `--out` deve già esistere.

```sh
npm run --silent test:ui:cli -- \
  --build .next/standalone --revision "$(git rev-parse HEAD)" \
  --out "$PROVE" --file e2e/ui-cli/web-091.jsonl
```

[La sequenza della candidata 0.9.1](../e2e/ui-cli/web-091.jsonl) configura e sblocca l’archivio di prova con passphrase e PIN sintetici. Crea Nomey Collaudo dalla UI, la cerca e apre la scheda. Aggiunge un documento di testo, attende la conferma di salvataggio, apre l’originale e ne verifica il contenuto. Torna al riepilogo e scrive una bozza. Restringe la vista da 1320 a 390 px, apre **Altro** e usa **Da decidere**. Torna alla bozza, ripristina 1320 px, chiude il compositore e riapre la bozza via tastiera verificando lo stesso testo. Sulla candidata, usa il percorso e lo SHA della relativa build. Le etichette appartengono alla build eseguita. Dopo una variazione della UI, usa `discover` per aggiornare le azioni.

Per guidare il banco dal terminale, ometti `--file` e invia singole righe come queste. Per riprodurre la sequenza via pipe, passa le stesse righe a stdin.

```jsonl
{"op":"discover"}
{"op":"fill","target":{"role":"textbox","name":"Nome e cognome"},"value":"Dottore Sintetico"}
{"op":"expectValue","target":{"role":"textbox","name":"Nome e cognome"},"value":"Dottore Sintetico"}
```

Un target è `{"role":"button","name":"Avanti"}` o `{"label":"Passphrase"}`. Sul Web usa `{"text":"Altro"}` per testo visibile esatto quando il censimento mostra testo senza un nome di ruolo. Ruolo e nome sono quelli del censimento, con corrispondenza esatta. Per scegliere fra omonimi aggiungi `id` al ruolo e al nome. Un array di target restringe il controllo in successione, per esempio una navigazione e poi un link al suo interno. Ogni livello deve identificare un solo controllo. La CLI si arresta sul primo target assente o ambiguo, prima di azionarlo. L’asserzione `hidden` può riuscire anche quando il controllo è assente.

| Azioni | Parametri oltre a `op` |
| --- | --- |
| `resize` | `width` e `height` interi in pixel CSS, rispettivamente 280–3840 e 240–2160. La ricevuta riporta il viewport osservato. |
| `discover` | `target` facoltativo per restringere il censimento |
| `click`, `focus`, `check` | `target` |
| `scroll` | `target`, con `deltaY` opzionale per la rotella in pixel |
| `press` | `key` come `Tab`, `Enter` o `Shift+Tab` e `target` facoltativo |
| `fill`, `select` | `target` e `value`, per `select` è il nome visibile dell’opzione |
| `expect` | `target` e `state` fra `visible`, `hidden`, `focused`, `enabled`, `selected`, `expanded` |
| `expectText`, `expectValue` | `target` e `value`. `expectText` accetta `contains: true` |
| `uploadText` | `target` del selettore file, `file` senza estensione e testo sintetico in `value` |
| `download` | `target` che avvia il download. L’esito registra nome, dimensione e SHA-256 |
| `screenshot` | `file` senza estensione, nella cartella di prova |
| `back` | Cronologia del browser |

La cartella della singola esecuzione contiene `ricevuta.jsonl`, i log e le catture richieste. La prima riga identifica la build verificata, il browser e l’archivio inizialmente vuoto. Le verifiche registrano lo stato osservato. Al termine il banco chiude il suo Chrome effimero e il suo server e rimuove la copia della build, l’archivio di prova e i download.

Nei copioni di prova, la CLI sostituisce il segnaposto del codice fiscale quando compila il campo. In locale, quando legge la schermata, riporta il segnaposto nel terminale e nel file `ricevuta.jsonl`. Le catture possono mostrare il valore generato. Conserva in privato le catture e le ricevute locali.

Su GitHub Actions, o se è impostata la variabile `CI`, il terminale e la ricevuta riportano la revisione della build, le condizioni di avvio, la riga del copione, l’azione e l’esito. Per leggere il testo di `discover` o il dettaglio di un errore, ripeti la prova in locale.

Su GitHub, il rapporto Playwright indica il file e la riga della prova, l’esito atteso, il risultato e la durata di ogni tentativo. Segnala anche i casi ammessi in quarantena. Il rapporto sui gesti mostra i conteggi e i tempi. Per vedere la sequenza dei comandi, le schermate, i filmati e le tracce occorre ripetere la prova in locale.

Il browser usa Chrome sandboxato e può raggiungere soltanto l’origine loopback assegnata al banco. Le azioni passano dai controlli del prodotto, comprese le conferme di primo avvio. Usa esclusivamente dati inventati. La CLI accetta i testi sintetici degli allegati in linea, senza percorsi di file da caricare. I gesti fisici, Touch ID, le operazioni riservate al medico e il collaudo su postazioni personali restano manuali. Il plugin `mediflow-local-ui` conserva il proprio mandato di navigazione.

## Copioni per la seduta sintetica

| Copione | Verifica |
| --- | --- |
| [Due rettifiche sul Web](../e2e/ui-cli/web-diary-revisions.jsonl) | 82 azioni da archivio vuoto. Apre e seleziona le tre versioni della nota in vista stretta, scorre e rientra alla bozza. |

Usa i comandi delle sezioni precedenti sostituendo il valore di `--file`. Per stdin ometti `--file` e usa il copione come ingresso del comando.
