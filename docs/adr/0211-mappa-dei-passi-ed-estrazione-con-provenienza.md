# ADR 0211. Mappa dei passi ed estrazione con provenienza

5 dicembre 2026 · Strategia accettata. Refs WUL-1052, WUL-1053, WUL-1054.

## Il documento durante la revisione

Quando il medico valuta una voce proposta dal Dossier deve poter leggere il passo da cui provengono il valore, il soggetto e la data. Due righe uguali in pagine diverse possono dire cose diverse. La citazione deve quindi identificare anche la versione del file e il punto in cui compare.

MediFlow calcola lo SHA-256 dei byte originali ed estrae i passi in locale. Ogni passo conserva un identificatore stabile nella mappa versionata, il testo, la pagina quando esiste e il riquadro quando la sorgente fornisce la geometria. Le coordinate si riferiscono alla pagina visibile dopo la rotazione, con origine in alto a sinistra. Un formato senza paginazione conserva la posizione nel testo. Una pagina illeggibile o priva di coordinate ha un esito esplicito. Un riferimento ricostruito su altri byte perde validità. Il digest identifica il contenuto. L’accesso e la validità della versione in scheda seguono gli ADR 0099 e 0102.

## Come nasce una proposta

Per un PDF con CDA2 incorporato il lettore locale riconosce il documento strutturato dal contenuto. Conserva la relazione tra il PDF, l’allegato e la sezione che contiene la narrativa o il codice. Il medico può consultare una sezione anche quando manca un riscontro univoco nella pagina. Il riquadro sulla pagina e la proposta che lo richiede sono disponibili solo in presenza di quel riscontro. Un codice di sezione descrive la sezione. Una diagnosi o una misurazione richiedono un’evidenza propria.

Dopo i CDA2, le prime famiglie da trattare sono i promemoria di ricetta, i promemoria di prenotazione, i piani terapeutici e i referti di laboratorio. Le regole di una famiglia lavorano sugli stessi passi. La configurazione locale contiene le intestazioni e le ancore specifiche dei documenti. Il repository contiene il motore, i contratti e gli esempi sintetici.

Per le altre famiglie il modello può proporre una voce citando uno o più passi della versione corrente. La verifica locale risolve le citazioni, controlla il soggetto, la negazione, la data e i campi che il medico dovrà confermare. Si distingue un codice trascritto da uno suggerito, anche per ICD, ATC, LOINC e UCUM. Se il valore manca o le fonti lo attribuiscono a soggetti diversi, il sistema si astiene. Le bozze prodotte da MediFlow o dall’assistente di lavoro sono escluse. Un documento con più pazienti attende la separazione confermata. La conservazione dell’originale e la decisione clinica restano gesti distinti.

La revisione presenta insieme la voce e la sua fonte. Il medico può conservarla, correggerla o scartarla. Solo la conferma passa allo scrittore clinico già responsabile del dato, con provenienza e audit. Il registro delle proposte diagnostiche, il Dossier e l’estrazione preparata mantengono le autorità definite negli ADR 0087, 0175 e 0176. La lettura dei documenti usa il processo locale previsto dall’ADR 0198. Un eventuale lavoro differito o esterno segue le sedi di esecuzione, le ricevute e i vincoli di uscita degli ADR 0077, 0089 e 0090.

## Come si misura la prima ondata

Si confrontano le versioni prima e dopo sugli stessi documenti, deduplicati per contenuto. Il riferimento indipendente conta pagine, righe con coordinate e sezioni del CDA. La selezione per formato è fissata prima della prova. Per i CDA incorporati si verifica l’intero insieme censito. Un errore del lettore, un limite di risorse o un’astensione restano nel denominatore applicabile.

| Misura | Denominatore e soglia di questa qualifica |
| --- | --- |
| Pagine PDF con un passo localizzato | Almeno il 95% delle pagine con testo nativo e con un riquadro valido nel riferimento deve restituire almeno un passo con testo concordante, stessa pagina e riquadro sovrapposto. |
| Righe localizzate | Si riporta la frazione di righe di riferimento con parole riscontrate nella stessa zona della pagina. Scansioni, testo senza geometria e pagine illeggibili hanno un conteggio separato. |
| PDF con CDA2 riconosciuto | Almeno il 95% di tutti i PDF con un CDA2 nel censimento indipendente deve restituire una fonte CDA verificabile. |
| Sezioni narrative recuperate | Almeno il 90% di tutte le sezioni con testo nel riferimento deve essere risolvibile nell’allegato corretto, con testo concordante e codice di sezione quando dichiarato. Le sezioni con un riscontro univoco sulla pagina si contano a parte. |
| Proposte utilizzabili | Il 100% delle proposte esposte come utilizzabili deve risolvere i propri passi nella versione corrente. I casi sintetici privi di riscontro, con soggetti discordanti o senza conferma del medico devono produrre zero scritture cliniche. |

La copertura misura quanto il medico può ritrovare nella fonte. L’accuratezza del giudizio clinico richiede una verifica distinta. Ogni famiglia successiva dichiara prima della prova le zone attese, la soglia e i motivi di astensione. I risultati del corpus e i materiali di verifica restano in locale.

## Origine interna e separazione

Il lettore locale riconosce le fonti interne attraverso un registro qualificato
dell’installazione. L’ambiente del processo Web può fornire
`MEDIFLOW_DOSSIER_INTERNAL_ORIGINS` con coppie `sha256:draft` o
`sha256:final` separate da virgole. Il digest riguarda il file intero. Registra
una coppia solo quando il flusso di emissione permette di accertare sia l’origine
sia lo stato. Conserva valori e configurazione nell’installazione locale.

La separazione guidata richiede una mappa completa e un identificativo verificabile
per ogni pagina. Il medico può consultare il PDF iniziale prima di confermare
l’assegnazione. Il renderer locale ricostruisce ciascun nuovo PDF dalle sole
immagini delle pagine visibili, nell’ordine iniziale e con l’orientamento di
lettura. Il Dossier rilegge l’identificativo su ogni pagina del nuovo file prima
di proporlo alla scheda. Il record conserva l’impronta del PDF iniziale e i
numeri delle sue pagine. Pagine condivise, componenti interattivi, allegati o
una verifica incompleta richiedono originali distinti. Una scansione illeggibile
resta nell’inventario della selezione, fuori dalle schede.

## Aggiornamento del 6 dicembre 2026

Il percorso con conferma esplicita descrive la prima consegna. Per l’acquisizione delle voci deterministiche complete e la revisione motivata dei casi dubbi si applica l’[ADR 0212](./0212-acquisizione-documentale-verificata.md).
