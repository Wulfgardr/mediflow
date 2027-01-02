# MediFlow Ambulatorio per Codex

Una chat per visita. «Visita» acquisisce il dettato e individua i PDF del paziente. «Fine visita» prepara il Dossier verificato e lo deposita nella cassetta cifrata. Le proposte cliniche attendono la revisione del medico in «Da decidere», secondo [ADR 0190](../../docs/adr/0190-mandato-agenti-e-cassetta-della-visita.md).

## Installazione

Servono Codex con i comandi `codex plugin`, Node 24, Python 3.9 o successivo e `pdftotext` (Poppler) nel PATH di Codex. La configurazione va fatta da una checkout MediFlow della stessa revisione. Il comando copia server, verificatore, generatore della nota e font in `~/.mediflow-ambulatorio/installazioni/<sha256 del ledger>`. Il ledger registra versione del plugin, revisione (con `+modifiche` se la checkout non è pulita), percorso di Node e impronta di ogni file. Il launcher privato punta a quella copia: cambiare ramo o spostare la checkout non cambia il codice che gira. All'avvio il server rifiuta una copia con file alterati, aggiunti o mancanti, permessi diversi o un Node diverso. Anche la configurazione rifiuta di riusarla: rimuovi quella cartella e configura di nuovo.

Dalla radice di MediFlow, con l'indirizzo dell'istanza locale al posto dell'esempio:

```sh
npm ci
npm run prepare:dependencies
node plugins/mediflow-ambulatorio/start.mjs configura http://127.0.0.1:3000
codex plugin marketplace add .
codex plugin add mediflow-ambulatorio@mediflow
```

Il comando di configurazione accetta dopo l'origine una cartella PDF assoluta in sola lettura. Se omessa usa `~/Downloads`. Dopo la cartella puoi elencare i CF dei prescrittori, se noti da una fonte autorizzata. I CF configurati valgono per il filtro locale. In MediFlow imposta il CF del medico nel profilo per il controllo del browser.

## Collegamento a MediFlow

In **Impostazioni → Agenti → Codex · Ambulatorio** apri **Cartella del kit**. Inserisci il percorso stampato da `configura` e scegli **Salva percorso**. Premi **Collega**, verifica a quale fornitore autorizzi il passaggio dei dati ed inserisci il PIN in MediFlow. Quando il kit è collegato puoi cambiare la cartella dei PDF ripetendo `configura` con lo stesso indirizzo di MediFlow. Per passare ad un’altra istanza usa prima **Scollega**.

Apri una chat Codex ed abilita la skill Ambulatorio. Se Codex lo richiede, autorizza il server del plugin per la cartella in uso.

Puoi anche registrare il plugin con un codice. In **Impostazioni → Agenti** crea un mandato per OpenAI che autorizzi il passaggio dei dati clinici al fornitore. Scrivi «Collega MediFlow» in Codex, confronta il codice, scegli «Rinnova allo sblocco» ed approva con il PIN in MediFlow. Scrivi «Fatto» nella chat per completare la registrazione.

Dal successivo sblocco con PIN o passphrase, o con «Rinnova accesso» quando MediFlow recupera la chiave da un’altra scheda, il plugin ritira da solo il mandato di 24 ore quando gli serve. Per revocare la registrazione o vedere l’ultimo rinnovo apri **Impostazioni → Agenti**.

Per ogni visita apri una chat e detta «Visita…». Il plugin chiede conferma se il CF manca, è invalido o è ambiguo. Prima del deposito puoi dire «Correggi…» nella stessa chat. Il plugin aggiunge la correzione al dettato, conserva il Dossier precedente e prepara una nuova versione. Con «Fine visita» usa la ricevuta di deposito per ritrovare la visita in «Da decidere».

## Dove restano i dati

La configurazione, le credenziali e l'archivio delle visite del plugin risiedono in `~/.mediflow-ambulatorio`, con directory 0700 e file clinici e credenziali 0600. L'archivio locale del plugin conserva dettati, PDF e versioni del Dossier in chiaro con quei permessi. La cassetta MediFlow riceve buste cifrate. I testi clinici della chat e dei PDF accettati possono passare al servizio Codex autorizzato dal mandato.

La finestra temporale seleziona i candidati. Il filtro ammette un solo CF paziente, esclude i CF dei prescrittori riconosciuti e gli hash già assegnati nella giornata. Un candidato ricavato dai PDF richiede conferma. Il Dossier verifica hash, identità e citazioni sui PDF originali. Per i fatti dettati conserva il contesto nella trascrizione integrale e in un PDF separato dalla nota SOAP. Le nuove citazioni devono essere rintracciabili anche in quel PDF. Il deposito blocca la versione verificata. Se cambiano i referti prima del primo deposito, il plugin chiede di rileggerli e di preparare di nuovo il Dossier. Dopo un’interruzione si riparte dalla stessa visita e dalle buste salvate. Se nel frattempo è cambiato il mandato, il plugin può cifrare di nuovo gli stessi contenuti solo per una visita non ancora aperta in MediFlow. Per una visita già aperta con il mandato precedente, verifica lo stato in MediFlow prima di procedere.

Il plugin porta dal kit Python solo il riconoscimento del dettato, la selezione dei PDF e la generazione della nota. Questa scelta conserva i controlli già esercitati nel kit e rende installabile la visita da una chat qualsiasi. Il server TypeScript chiama il client agenti condiviso per il collegamento e il deposito. La verifica usa il parser MediFlow della revisione installata. Il kit originale, il suo progetto Codex e il suo file di deposito restano fuori da questo percorso.

La prova tecnica usa dati sintetici. Per replicarla, usa un archivio MediFlow sintetico e una cartella PDF di prova. Configura il plugin con una `HOME` di prova e installalo in una `CODEX_HOME` temporanea. Avvia Codex con entrambe le variabili da una cartella di lavoro vuota.

I PDF generati incorporano DejaVu Sans Mono 2.37, dalla [release del progetto](https://github.com/dejavu-fonts/dejavu-fonts/releases/tag/version_2_37). La licenza è nella cartella [fonts](fonts/DejaVu-LICENSE.txt).
