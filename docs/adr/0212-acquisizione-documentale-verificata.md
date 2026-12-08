# ADR 0212. Acquisizione documentale verificata e revisione dei casi dubbi

6 dicembre 2026 · Strategia accettata. Refs WUL-1052, WUL-1055, WUL-1056.

Quando importa un documento, il medico deve poter ritrovare in scheda quanto la fonte dichiara senza confermare una trascrizione ripetitiva. Se il sistema non può stabilire a chi appartiene un valore, che cosa significa o dove è scritto, il medico deve vedere il punto da risolvere.

## Quando una voce si può acquisire

La decisione riguarda la singola voce. Il Dossier può acquisirla durante l’import autorizzato in una sessione sbloccata quando sono soddisfatte insieme queste condizioni.

1. Un lettore deterministico qualificato per la famiglia e per il tipo di voce ha riconosciuto una fonte definitiva. Il profilo di lettura ha una versione e una prova ripetibile. Un testo, un’etichetta di file, una selezione del paziente o l’esito dichiarato da chi ha preparato il documento non costituiscono una prova.
2. Il documento identifica un solo assistito nel ruolo corretto. L’identificativo verificato coincide con una sola scheda. Un medico prescrittore, un familiare o un delegato mantengono il proprio ruolo. Un documento con più assistiti resta fuori dalle schede fino alla separazione confermata. Ciascun nuovo originale separato deve superare la verifica di identità e contenere solo le pagine di pertinenza. Una pagina condivisa resta da risolvere. Le bozze interne con origine accertata sono escluse.
3. Ogni campo obbligatorio ha valore, significato e passo verificabili dai byte dell’originale. Si conservano lo SHA-256 integrale, la pagina e tutti i riquadri pertinenti. Nel CDA2 si conserva anche il digest dell’allegato e la posizione XML. Chi scrive ricostruisce i campi dalla fonte corrente. Un riquadro di un’altra versione, una mappa insufficiente per il riscontro, un valore discordante o uno stato incerto mandano la voce in revisione.
4. Il confronto con la scheda usa dati leggibili e correnti. Una voce già presente con lo stesso contenuto non viene duplicata. Un’incompatibilità o una modifica concorrente richiede riconciliazione. L’operazione può creare solo le registrazioni documentali previste dal profilo e per le quali il prodotto sa mostrare la fonte e ritirare la scrittura.

Il primo perimetro comprende le voci documentali del CDA2 e le righe del promemoria di ricetta. Il giorno di creazione del documento può sostenere la data di una voce di diario documentale soltanto quando sono verificabili sia il ruolo sia il riscontro secondo il contratto CDA. Data di nascita, prelievo, firma o importazione non sono ripieghi. La data di una misurazione deve appartenere alla misurazione. La ricetta conserva ciò che è stato prescritto, compresi tipo, descrizione, codice, quantità e data di prescrizione. Una richiesta di farmaco non prova l’assunzione. Il promemoria di una prestazione non prova che sia stata eseguita. [D.M. 2 novembre 2011, art. 1, all. 2](https://www.gazzettaufficiale.it/eli/id/2011/11/12/11A14746/sg)

### Documento CDA2 definitivo

CDA R2 non prevede uno stato del documento nell’intestazione: l’estensione `sdtc:statusCode` serve solo a segnalare un documento non completato. Un CDA2 è definitivo per il Dossier quando ha un solo `legalAuthenticator` con `signatureCode` uguale a `S`, nessuno stato diverso da `completed`, `setId` e `versionNumber` validi, `versionNumber` uguale a 1 e nessun `relatedDocument`. Un documento che sostituisce o integra un altro (`versionNumber` maggiore di 1 o un `relatedDocument`) resta in revisione, perché la scheda può contenere le voci della versione precedente. Resta in revisione anche una versione superata da una più recente con lo stesso `setId` nello stesso import. La data di creazione è `ClinicalDocument/effectiveTime`; la data della firma legale, della prestazione o del ricovero non la sostituisce. [HL7 CDA R2, ClinicalDocument](https://hl7.org/cda/stds/core/2.0.3-sd/StructureDefinition-ClinicalDocument.html) · [ParticipationSignature](https://terminology.hl7.org/CodeSystem-v3-ParticipationSignature.html) · [ActRelationshipType](https://terminology.hl7.org/CodeSystem-v3-ActRelationshipType.html) · [Schematron FSE 2.0](https://github.com/ministero-salute/it-fse-catalogs/tree/main/schematron)

## Fonte, registrazione e ritiro

Il Dossier conserva in forma cifrata l’originale prima di registrare una voce. In scheda la voce indica «Acquisita dal documento». Il collegamento apre per quel paziente la pagina originale, con il passo evidenziato. La fonte resta raggiungibile dopo una nuova sessione. Le operazioni ordinarie sull’allegato devono preservare il legame finché esiste una voce automatica attiva. In caso di cancellazione deliberata del documento si devono risolvere prima le voci dipendenti.

La ricevuta persistente identifica voce, documento, profilo, paziente, record di destinazione e versione. L’audit distingue l’operazione automatica dalla decisione del medico e registra l’esito senza riportare valori clinici nei log tecnici. I tentativi ripetuti rileggono lo stato persistito. Una risposta persa, una chiusura dell’applicazione o due importazioni concorrenti non devono produrre una seconda copia.

L’annullamento può riguardare una voce o le voci di un documento. Può ritirare solo registrazioni create da quella operazione. Conserva le voci preesistenti e le correzioni successive. Se il medico ha già modificato un dato, la revisione indica quale modifica impedisce l’annullamento automatico. Il risultato per ciascuna voce resta nell’audit. Un nuovo import dello stesso originale non ripristina di nascosto una voce annullata.

## Cosa arriva al medico

La coda riporta il motivo concreto e la fonte disponibile. Per esempio, «Manca la data di prescrizione», «Il codice dell’assistito identifica due schede» o «La quantità è diversa da quella già in scheda». Mostra i passi che sostengono i valori leggibili e, quando esistono, quelli discordanti. Se manca proprio il passo, apre il documento e segnala il campo che non è stato localizzato. Una fonte esclusa ha un esito distinto. Un documento privo di voci leggibili o di una famiglia riconosciuta resta visibile con il motivo.

Le proposte ottenute esclusivamente da un modello restano in revisione. Anche un punteggio elevato, da solo, non dimostra l’esattezza della voce. Quando è disponibile una misura qualificata sotto soglia, la coda indica la confidenza insufficiente e quale elemento richiede verifica. Se manca una misura attendibile, il motivo dichiarato è l’origine esclusivamente da modello. Un profilo futuro dovrà dimostrare la prestazione sui suoi campi e sui casi avversi prima di ampliare il perimetro. I provider continuano a non avere accesso agli scrittori clinici.

## Prove di accettazione

| Proprietà | Prova |
| --- | --- |
| Provenienza e precisione | Il 100% delle voci automatiche deve coincidere con il riferimento indipendente su tutti i campi obbligatori, risolvere tutti i passi e riaprire l’originale conservato. Zero scritture automatiche nei controlli negativi per soggetto, stato, fonte, modello e conflitto. |
| Bozze e più assistiti | Il 100% delle bozze con provenienza accertata e delle fonti con più assistiti verificati resta fuori dalle schede. Si riportano separatamente i casi sospetti, i ruoli secondari, i falsi blocchi e i documenti separati. |
| Campi del promemoria | Per ciascuno di soggetto, riferimento della ricetta, data, descrizione della riga, quantità e codice indicato, almeno il 90% delle occorrenze leggibili nel riferimento nativo deve essere recuperato con il passo corretto. Si misurano separatamente scansioni, immagini, campi illeggibili, documenti non riconosciuti e righe completamente applicabili. |
| Revisione, ripresa e ritiro | Ogni dubbio deve avere un motivo. Prove sul percorso di produzione verificano riapertura, tentativi concorrenti, annullamento per voce e per documento, errore parziale e protezione di una modifica clinica successiva. |

Per famiglia il rapporto riporta fonti e voci automatiche, dubbie, già presenti ed escluse, con i rispettivi denominatori. L’esattezza del valore e la disponibilità di tutti i campi sono misure distinte. Il confronto sul corpus resta locale. Ogni confronto con uno stato di scheda simulato è dichiarato.

## Decisioni precedenti e destinazione d’uso

Questa decisione supera in parte gli ADR 0084, 0086 e 0211 per la registrazione deterministica di un dato già dichiarato e verificato nella fonte. Restano in vigore le revisioni richieste per proposte diagnostiche, inferenze del modello, suggerimenti terapeutici e percorsi privi di un profilo qualificato. Il presidio delle scritture riserva questa capacità al percorso documentale verificato. Il presidio delle dichiarazioni di prodotto ammette una descrizione circoscritta alle famiglie effettivamente consegnate.

Per l’ADR 0065 cambia il gesto del medico: una trascrizione documentale qualificata può entrare direttamente in cartella. Istruzioni, descrizione pubblica e valutazione dei rischi devono riflettere questo impiego effettivo. Il prodotto non formula una diagnosi, non emette una ricetta e non assume decisioni terapeutiche attraverso questa funzione. L’eventuale qualificazione regolatoria dipende dalla funzione e dalla destinazione dichiarata. [Regolamento (UE) 2017/745, art. 2, punto 12](https://eur-lex.europa.eu/eli/reg/2017/745/oj?locale=it) · [Guida MDCG 2019-11 rev. 1](https://health.ec.europa.eu/latest-updates/update-mdcg-2019-11-rev1-qualification-and-classification-software-regulation-eu-2017745-and-2025-06-17_en)
