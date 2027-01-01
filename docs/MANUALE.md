# Manuale di MediFlow

Apri MediFlow dal launcher e scegli **Nel browser**. Quando hai aperto l'archivio, la [scheda](#ambulatori-e-pazienti) è il punto da cui riprendere il lavoro. Il [README](../README.md#provalo) rimanda alle istruzioni della versione pubblicata.

Puoi cambiare la dimensione dei caratteri nelle preferenze del browser o usare lo zoom. I font dell'interfaccia sono inclusi e disponibili anche offline.

## Installazione e avvio

### Requisiti

* Un computer recente. Consiglio Apple Silicon M1/M2/M3 o successivi.
* Circa 15GB liberi se usi i modelli AI locali.

### Avvio rapido

1. Installa Node 24 e apri la cartella Git di MediFlow.
2. Fai doppio clic su `MediFlow.command` (Mac), `MediFlow.cmd` (Windows) o
   `MediFlow.sh` (Linux, da rendere eseguibile se necessario).
3. Lascia aperto il terminale e, nella pagina che si apre, scegli
   **Nel browser**.
4. Se mancano le dipendenze, conferma **Installa le dipendenze**: `npm ci`
   richiede il registro npm. La prima volta per ogni versione MediFlow
   prepara la build di produzione: la pagina mostra le fasi e il tempo.
5. Il browser apre MediFlow soltanto dopo il controllo della revisione.

**Ricorda la mia scelta** salva una preferenza per questa cartella sorgente
nella configurazione utente: `~/Library/Application Support/MediFlow/launcher`
su Mac, `%APPDATA%\MediFlow\launcher` su Windows,
`$XDG_CONFIG_HOME/mediflow/launcher` o `~/.config/mediflow/launcher` su Linux.
La cartella scelta con `MEDIFLOW_DATA_DIR` non riceve preferenze o lock del
lanciatore. I vecchi file riconosciuti del lanciatore vengono spostati nella
configurazione. Se un vecchio avvio è ancora attivo, arrestalo prima.
**Cambia** nella pagina di attesa torna alle scelte. Per riaprirle dal
terminale usa `node scripts/mediflow.mjs --scegli`. **Arresta MediFlow** o
Ctrl+C chiudono i processi di questo avvio, lasciando intatta un'altra istanza.

Se non hai display o browser, usa il menu numerato del terminale. Per un avvio
senza domande: `node scripts/mediflow.mjs --scelta web --senza-browser`.
Su Linux il comando facoltativo
`node scripts/mediflow.mjs install-desktop-entry` aggiunge MediFlow al menu.

Se la cartella contiene modifiche non committate, trovi **Apri per sviluppo**.
Non viene costruita la produzione. **Accesso per agenti** avvia il collegamento locale
per un client autorizzato e riserva il terminale al protocollo: non concede
accesso clinico da solo, mentre i servizi AI restano facoltativi.

---

## Sicurezza e PIN

Puoi fare il primo avvio in una cartella senza database che contiene solo
i file di servizio riconosciuti. Se contiene backup, residui SQLite o altre voci
sconosciute, MediFlow segnala il database mancante: verifica il percorso o
ripristina esplicitamente un backup. Non eliminare file per aggirare il controllo.

Al primo avvio MediFlow ti chiede di creare un **Profilo Medico** e un
**PIN**, con cui proteggere l'accesso ai dati cifrati.

### Conservare il PIN

Il PIN protegge i dati attraverso la gestione locale della chiave: conservarlo
è quindi essenziale per poterli riaprire.

> [!WARNING]
> **Se perdi il PIN, MediFlow non può aprire i campi clinici cifrati con quella chiave.** Non c'è "recupero password" via email, né un servizio centrale di recupero.

La protezione è a livello di campo, non di intero database: il limite di recupero riguarda le chiavi gestite localmente e i campi che esse proteggono.

---

## Ambulatori e pazienti

### Ambulatori Multipli

Puoi distinguere le sedi di lavoro creando più ambulatori, per esempio
"Studio Roma" e "Guardia Medica".

* Ogni ambulatorio ha un colore che lo distingue.
* L'assegnazione dei pazienti all'ambulatorio è esplicita.

### Scheda Paziente

Dalla lista, **Apri scheda paziente** ti porta direttamente alla scheda.
Il **Quadro** mostra la stessa vista dentro il cockpit, senza ricaricarne
la rotta.

* **Anagrafica**: a sinistra, per mantenere riconoscibile il paziente.
* **Diario Clinico**: al centro, dove scrivere le note visita per visita.
  Le voci eliminate restano recuperabili e possono essere ripristinate, con
  motivo tracciato. Lo stesso vale per terapie, checkup e osservazioni.
* **Storia**: a destra, con i riassunti dei documenti precedenti.

Se usi l'AI locale, il pannello **Cosa rivedere adesso** raccoglie le
proposte da approvare. Vederle qui non equivale ad averle registrate:
nessuna voce viene scritta in cartella senza la tua conferma.

Per riprendere il lavoro sui casi visibili senza aprire ogni scheda,
la lista pazienti mostra anche una piccola **agenda operativa**: PRIAMO,
valutazioni, visite e follow-up già pianificati nella sezione controlli.

### Importare una cartella e riprendere la revisione

Nei documenti della scheda, apri **Dossier** e premi **Scegli cartella**.
Per ogni gruppo confronta gli originali con la **Scheda di destinazione**.
Se un documento non identifica la persona, conferma solo dopo aver verificato
a chi appartiene. Se cambi destinazione, verifica di nuovo gli originali.

In **Rivedi il dossier**, controlla il nome accanto a **Scheda in revisione**.
Prima di cambiare scheda, salva le modifiche che vuoi conservare.

Se dopo un salvataggio compare **Dossier non leggibile**, usa **Rileggi dossier**.
L’esito della revisione resta visibile. Il pulsante aggiorna il dossier
senza ripetere il salvataggio. Se il riepilogo segnala una scrittura
da verificare, confronta il registro del documento con le voci in scheda
prima di proseguire.

---

## AI locale

Con le funzioni AI locali abilitate, MediFlow può aiutarti a leggere i
documenti clinici e prepararne sintesi sul computer, senza richiedere
internet per l'elaborazione.

### Caricare un documento

1. Vai nella scheda di un paziente.
2. Clicca su **Carica documenti** e scegli il file. Puoi allegare PDF, JPEG,
   PNG e file di altri tipi riconosciuti dal browser.
3. Il caricamento salva l’allegato. Per leggerne il testo, scegli
   **Estrai testo** dal menu **Altro**.

### Cosa succede?

1. **Estrazione del testo**. MediFlow legge il testo presente nei PDF supportati.
   Usa l’OCR locale solo sulle pagine dei PDF che lo richiedono, se il motore
   è disponibile. L’estrazione si ferma sui file immagine. Puoi consultarli
   con **Apri**. Se manca un testo utilizzabile, la sintesi si ferma.
2. **Sintesi clinica**. Scegli **Prepara sintesi** dal menu **Altro**.
   Clicca su **Genera proposta**. Verifica i dati e scegli
   **Conferma e genera proposta**. Rivedi il riassunto confrontandolo con il
   documento. Gli eventuali errori restano visibili.
    * *Esempio*: Un referto ospedaliero di 10 pagine può dare luogo a una sintesi
      come: *"Paziente dimesso dopo polmonite. Terapia: Augmentin per 5gg. Controllo RX tra 1 mese."*
3. **Archiviazione**: documento e sintesi restano associati al paziente,
   così da poterli ritrovare nello stesso contesto.

> [!NOTE]
> L'elaborazione avviene sul tuo computer. Nessun dato paziente viene inviato a servizi cloud di default.

---

## Terapie e ICD-11

### Terapie

Puoi aggiungere farmaci alla scheda e aggiornare la lista delle terapie
per mantenerla allineata al lavoro sul paziente.

### Diagnosi e resolver ICD-11

La diagnosi può restare un testo libero. Quando è utile affiancarle una
codifica, il catalogo WHO MMS 2026-01 permette di cercare per codice o titolo
inglese senza Docker dopo acquisizione verificata. Il servizio WHO locale resta
opzionale. La selezione richiede revisione e salvataggio esplicito.

* Inserisci una diagnosi e, quando utile, richiedi un suggerimento codificato
  (es. `5A10`).
* Un codice strutturato può supportare il riuso futuro, ma da solo non garantisce
  validità clinica o interoperabilità.

---

## Su telefono e tablet

L'app Swift per iPhone e iPad resta nel repository. Per sapere quali pacchetti puoi installare e quali sistemi sono stati provati, consulta la [nota della release](https://github.com/Wulfgardr/mediflow/releases/latest). Alla scrivania usa il browser, anche su Mac.

## FAQ

**Posso usare MediFlow su iPad?**
I client dedicati sono in sviluppo. Il computer principale resta la home-base:
iPadOS e iPhone sono in definizione sul contratto locale `/api/v1`, senza
accesso diretto al database remoto. Non sono app complete distribuite con
la release sorgente.

**Se si rompe il computer?**
Per prepararti a un guasto, vai in **Impostazioni → Backup e ripristino** e
crea regolarmente un **backup completo cifrato**. È una copia dell'archivio
SQLite, con account, chiavi protette e storico. Per crearlo usa un account
amministratore sbloccato con passphrase, in Chrome o Edge. Conserva il file
`.mediflow-recovery`
fuori dal computer, insieme al kit di recupero corrispondente. Conserva la
chiave su carta separatamente. Il backup non recupera originali esterni già
mancanti.

Su un computer nuovo servono il backup, il kit corrispondente e la sua chiave.
Segui **Recupero su un computer nuovo** nella schermata Backup e le
[istruzioni di ripristino](backup-restore-drill.md#backup-completo-dopo-la-perdita-del-computer).
Verificare il file cifrato non equivale a provare un ripristino.

L'**esportazione portabile** `.mediflow` serve a ripristinare le collezioni
esportabili in un archivio esistente. Non contiene account né involucri delle
chiavi e non sostituisce il backup completo. Il ripristino sostituisce i dati
del formato portabile, mentre account e chiavi dell'archivio restano invariati.

Il backup completo e il backup programmato elaborano i nuovi file a blocchi
o per record. Per creare il backup completo serve spazio libero sul disco
dell’archivio e su quello in cui salvi il file. I file precedenti restano
leggibili e possono richiedere più memoria durante la verifica e il ripristino.

All'apertura su macOS e Linux, MediFlow limita al proprietario l'accesso a
`medical.db` e ai file di lavoro SQLite `-wal` e `-shm`. Non modifica file
di altri utenti o collegamenti simbolici, che impediscono l'apertura.
Se non riesce a verificare o correggere questi permessi, l'apertura si ferma:
conserva l'archivio e i file di lavoro, senza eliminarli per forzare l'avvio.
Se hai scelto una cartella dati personalizzata, assicurati che sia accessibile
solo al tuo utente prima di allegare originali al repertorio protesico.

**È a norma GDPR?**
Cifratura e gestione locale dei dati sono misure tecniche, non una garanzia
complessiva di conformità. La conformità legale dipende anche dalle misure
organizzative e operative con cui usi il sistema.

---
Se ti serve supporto, apri una issue o consulta la documentazione tecnica.


## Fonti personali della protesica

In Repertori, **Protesica e ausili** mostra il numero di fonti e voci locali.
Apri Gestisci fonti per importare un listino o nomenclatore della tua ATS/ASL
oppure un elenco aziendale. Non è un catalogo normativo completo e MediFlow
non verifica eleggibilità, validità prescrittiva o attualità della fonte.

1. Esporta l’eventuale foglio Excel in CSV UTF-8. XLSX non è letto direttamente.
2. Scegli il file (massimo 2 MiB e 20.000 righe), indica virgola o punto e virgola
   e associa esplicitamente le otto colonne. Le colonne delle date possono
   contenere celle vuote. Codifica, codice, descrizione, versione, fonte e ambito
   sono obbligatori. Ogni file dichiara una sola fonte/versione/ambito/codifica.
3. Indica ente, data e note se utili. Genera una nuova anteprima dopo qualsiasi
   modifica alla mappatura o ai metadati. Controlla campione, errori e conteggi,
   accetta la fonte e conferma. Duplicati o errori bloccano tutto il file.
4. In Fonti e originali allega PDF o altri documenti senza dati dei pazienti.
   Puoi indicare pagina o sezione. Massimo 25 MiB per originale, 100 MiB e 1.000
   documenti complessivi. Gli originali sono aggiuntivi e non sostituibili dalla UI.
   Il collegamento scarica il documento per aprirlo con l’applicazione locale.

Fonti diverse con lo stesso codice convivono. A parità di nome, versione e
ambito l’import aggiorna la fonte esistente, mentre una versione diversa crea una
fonte distinta. I codici assenti dal file restano. I dati precedenti sono
migrati in fonti derivate dai campi già presenti, senza recuperare voci che
fossero state sovrascritte prima dell’aggiornamento.

Nella nuova prescrizione cerca e filtra per fonte, poi premi Usa voce nella
bozza. Il codice mantiene la propria codifica e non compila automaticamente
il campo ISO. Salva solo dopo la revisione clinica. Una revisione cambiata
richiede una nuova scelta. Modificare manualmente la descrizione nella bozza
annulla la selezione dal catalogo. La prescrizione conserva uno snapshot della
voce, dei metadati del suo import e dei riferimenti agli originali allegati a
quell’import al momento del salvataggio. Gli import successivi non lo modificano. Le prescrizioni precedenti restano
leggibili e non ricevono provenienze ricostruite automaticamente.

Originali, catalogo e snapshot di provenienza sono in chiaro nel database
locale; la descrizione clinica segue la cifratura dei campi esistenti. Il backup
web e quello schedulato includono gli originali conservati come BLOB SQLite e
il ripristino è atomico. Se un originale referenziato manca o non corrisponde
a fonte, import, hash o dimensione dichiarati, il backup e il ripristino sono
rifiutati prima di modificare l’archivio di destinazione.
Un originale mancante o alterato non viene restituito come verificato. Gli
aggiornamenti degli originali richiedono una nuova allegazione esplicita.

I codici assenti da un nuovo import conservano i metadati e gli originali del
proprio import. I nuovi allegati appartengono all'import corrente della fonte.
Ridurre il limite configurato per gli upload non impedisce di scaricare gli
originali già conservati. Il client Apple attuale ignora lo snapshot di
provenienza e non offre la gestione delle fonti.

### Catalogo ICD-11 incorporato

In Impostazioni, Repertori, Terminologia WHO si legge lo stato del catalogo
MMS 2026-01 inglese. Un catalogo pronto permette ricerca per codice o titolo
senza Docker, credenziali o rete. Il bundle include l’archivio WHO originale:
35.664 categorie con codice, importate e verificate al primo uso.
Aggiorna dalla WHO scarica un’anteprima
con conferma. Attiva catalogo verificato richiede una seconda conferma e conserva
la versione precedente ripristinabile. Il download non invia dati della cartella.

Il controllo codice verifica la presenza della categoria, non la diagnosi clinica.
Niente sinonimi, traduzione italiana o postcoordinazione. Dati WHO CC BY-ND 3.0 IGO,
non MIT. Sono accettati file tab-separated UTF-8, anche in ZIP. XLSX non è supportato.
Le diagnosi cambiano solo dopo selezione e salvataggio espliciti del medico.
Il servizio WHO Docker rimane opzionale. [Procedura e limiti](./icd-who-setup.md).

In **Impostazioni > Diagnostica** trovi il numero di diagnosi ICD-11 prive sia
dell’indirizzo della voce sia della versione del catalogo. Il totale comprende
anche le diagnosi inserite fin dall’inizio senza riferimenti. Il conteggio
riguarda le schede di tutti gli ambulatori, comprese quelle archiviate.
Le schede eliminate sono escluse. Se una lista è illeggibile, il conteggio
resta indisponibile. Il controllo lascia intatte le schede.

## Catalogo farmaci AIFA

In **Impostazioni > Repertori**, abilita **Consenti verifiche e download del
catalogo pubblico AIFA via Internet** per permettere l'accesso alla fonte
ufficiale. Senza consenso puoi continuare a consultare il catalogo locale e
caricare un CSV già scaricato. La condivisione in rete locale non abilita
questo accesso Internet.

Quando apri Repertori o le relative impostazioni, MediFlow controlla le sole
intestazioni del file AIFA, al massimo ogni 24 ore, anche dopo un riavvio.
Mostra «Aggiornamento disponibile», «Nessuna variazione» oppure «Verifica non
disponibile». Un controllo fallito non svuota il catalogo. Per cataloghi
importati in precedenza può mancare una data AIFA confrontabile: aggiornarli
esplicitamente permette di acquisirla.

**Aggiorna ora** scarica e valida il CSV. La data AIFA indica la pubblicazione
dichiarata dal server, mentre la data di scarico indica l'acquisizione locale. Il
catalogo cambia solo dopo il completamento dei controlli. Il progresso mostra
i byte ricevuti, poi la validazione. Se AIFA risponde che il file non è cambiato,
non viene sostituito. Annullare richiede comunque di rileggere lo stato, perché
la richiesta potrebbe essere già stata completata.

Una riduzione sotto il 90% delle confezioni locali richiede una conferma
aggiuntiva. Il catalogo viene conservato finché non confermi. Per aggiornamenti
via Internet il file viene scaricato nuovamente e deve essere identico a quello
controllato e il catalogo locale deve essere rimasto invariato. La verifica
vale anche se il secondo file non presenta più una riduzione sotto soglia.
Se file o catalogo sono cambiati, rileggi lo stato e ripeti l'operazione.
Gli altri errori di validazione non possono essere forzati.

Durante una verifica o importazione, MediFlow rifiuta altri caricamenti e lo svuotamento del
catalogo perché un'operazione è già in corso. Attendi il termine
e ripeti l'azione.

Il CSV deve contenere AIC, denominazione, ATC e principi attivi. La copertura
è descrittiva e parziale: FORNITURA e STATO_AMMINISTRATIVO non sono conservati e
fascia e prezzo non sono presenti nel feed corrente. I dati non certificano
rimborsabilità, disponibilità o appropriatezza. Ogni sostituzione AIFA riuscita
conserva provenienza e audit locale. Nessun dato clinico viene inviato ad AIFA.
