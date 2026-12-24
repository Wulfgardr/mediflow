# ADR 0213. Lettura, sintesi e contesto dei documenti sanitari, in locale e con provider esterni

6 dicembre 2026 · Strategia proposta. Refs WUL-1052, WUL-1060, WUL-1064, WUL-1065.

Un documento sanitario serve al medico in tre momenti: quando arriva, quando apre la scheda e quando deve decidere qualcosa che quel documento informa. Gli ADR 0211 e 0212 stabiliscono come un passo si ritrova nell’originale e quali voci possono entrare in scheda senza conferma. Questa decisione estende lo stesso metodo a tre cose: la lettura dei documenti che non hanno una struttura nota, la sintesi di ciò che la scheda contiene, la scelta di che cosa mostrare e quando. Stabilisce anche come lo stesso compito si esegue con un modello sul computer del medico oppure con un provider esterno.

## Tre modi di leggere, una sola forma della voce

Ogni documento attraversa la stessa preparazione, locale e senza modello: conservazione dell’originale, impronta dei byte, testo e OCR, mappa dei passi, verifica dell’identità. Da lì una voce può nascere in tre modi.

1. Da una fonte strutturata incorporata nel documento, come il CDA2.
2. Da un lettore deterministico qualificato per la famiglia del documento.
3. Da un modello linguistico che riceve i passi già mappati.

I tre modi producono la stessa forma: tipo, concetto, soggetto, chi lo riferisce, stato, data dell’evento, quantità o dose quando pertinente, passi citati. Solo i primi due possono acquisire una voce secondo l’ADR 0212. Una voce nata dal modello passa da una verifica locale senza modello e arriva al medico con l’esito della verifica.

La verifica risolve ogni passo citato nella versione corrente del file. Cerca nei passi citati i numeri, le dosi, le date e il nome del concetto. Confronta soggetto e informatore con le parentele presenti nel testo. Controlla che lo stato dichiarato rispetti negazioni e formule di incertezza. Segnala due voci sullo stesso concetto e sulla stessa persona con stati incompatibili. Ogni dubbio ha un motivo che il medico può leggere. Una voce senza un passo risolvibile non viene presentata.

Le famiglie ricorrenti ricevono un lettore deterministico in ordine di frequenza. La maggior parte delle impaginazioni però compare poche volte. Il percorso con il modello è quindi la via ordinaria per questi documenti. Un formato che MediFlow non sa leggere ha un esito esplicito e il documento resta conservato e consultabile.

## Un compito, più motori

I compiti sono tre: proporre voci dai passi di un documento, rileggere una voce contro i passi che cita, scrivere un testo di sintesi a partire dalle righe del riepilogo. Ogni compito ha un contratto di richiesta e di risposta che non nomina il motore.

Un motore può essere un modello installato sul computer, un modello che richiede un disco o un nodo di casa, oppure un provider esterno raggiunto con l’adattatore ufficiale dell’ADR 0112. Le sedi di esecuzione restano quelle dell’ADR 0089. Il medico sceglie per ciascuna funzione dove può girare. Come stabilisce l’ADR 0100, MediFlow non sposta un compito su un’altra sede di propria iniziativa.

La risposta di qualunque motore passa dalla stessa verifica locale. Nessun motore dispone di uno scrittore clinico. La ricevuta identifica compito, versione del contratto, motore effettivo, versione della fonte ed esito, senza testo clinico.

## Lavoro in attesa

La preparazione locale si completa sempre, anche sul computer da solo. Quando il motore scelto per un compito non è disponibile, per esempio perché il disco è scollegato o il provider non è autorizzato, il compito resta in attesa. L’attesa è persistente ed è legata alla versione della fonte e a quella del contratto. Riprende quando il motore torna disponibile. Una fonte cambiata la invalida.

Il medico vede che cosa è in attesa e perché. Nel frattempo il documento resta consultabile, le voci deterministiche sono già al loro posto e la registrazione manuale è sempre possibile. I passaggi di stato seguono l’ADR 0090.

## Uscita verso un provider

Verso un provider esce solo il testo dei passi necessari al compito, pseudonimizzato in locale secondo gli ADR 0077, 0192 e 0194. L’anagrafica, le schede candidate e la mappa che ripristina i nomi restano sul computer.

L’uscita richiede insieme queste condizioni.

1. La funzione è stata abilitata per quel provider. In origine è spenta. Abilitazione e dichiarazione del titolare stanno solo nella memoria del processo: a ogni avvio di MediFlow ripartono spente e il medico le riconferma, e nessuna riga del database le accende.
2. Esiste un’evidenza valida della pseudonimizzazione per il motore di redazione in uso.
3. Il medico ha visto l’anteprima dei byte in uscita. Il consenso vale per quei byte e scade.
4. L’audit registra l’impronta della richiesta e l’esito. Se l’audit non si può scrivere, la richiesta non parte.

Un testo pseudonimizzato resta un dato sanitario. La base giuridica e l’accordo con il fornitore sono decisioni del titolare del trattamento. Il prodotto le registra come condizione dichiarata e non le presume. Il nome del modello di un provider è una configurazione qualificata per singola operazione e si aggiorna dopo una misura.

## Sintesi con la fonte per riga

La base è un riepilogo calcolato senza modello dai dati registrati. Risponde a quattro domande: che cosa sapere subito, che cosa è cambiato dall’ultima visita, che cosa è in sospeso, quali dati mancano. Ogni riga cita il record da cui viene e, quando esiste, il documento e il passo. Un dato assente viene dichiarato mancante. L’assenza non diventa un negativo clinico.

Sopra il riepilogo un modello può scrivere un testo. Riceve le righe numerate e ogni frase cita le righe che la sostengono. La verifica locale controlla che le righe citate esistano e che numeri, dosi e date della frase vi compaiano. Una frase priva di sostegno non viene mostrata. Il testo è una proiezione derivata e non entra fra i dati clinici. Porta la firma delle fonti e decade quando una di queste cambia.

Il riepilogo calcolato è sempre disponibile. Il testo del modello è facoltativo e dipende dal motore scelto.

## Il momento

I momenti sono cinque: apertura della scheda, inizio della visita, rinnovo di una terapia o di un piano terapeutico, istruzione di una pratica di invalidità o di protesica, arrivo di un documento nuovo. Ogni momento è una regola dichiarata di selezione e di ordinamento sulle stesse righe del riepilogo. La fonte dei dati è la stessa per tutti.

Le scadenze richiedono date di fine validità strutturate per piano terapeutico, esenzione, verbale di invalidità e collaudo dell’ausilio. Finché una data non è registrata come dato, il riepilogo non la deduce dal testo.

MediFlow mostra queste informazioni dentro le superfici che il medico sta già usando. Non invia avvisi e non assegna priorità cliniche.

Le regole consegnate (`lib/patient-summary-moments.ts`) scelgono sezioni e righe; dentro ogni sezione l'ordine è per data, poi per nome.

| Momento | Righe |
| --- | --- |
| Apertura della scheda | Da chiarire; allergie, problemi, terapie attive, esenzioni, ausili; cambiato dall'ultima visita, con i referti di data successiva; ultimi risultati, cioè l'ultimo valore di ogni serie con il precedente, le prestazioni refertate e quelle con l'esito scritto e il referto non segnato, anche per una sola voce della ricetta, insieme per data; in sospeso, con le terapie da verificare; dati mancanti. |
| Inizio della visita | Le stesse righe dell'apertura. |
| Rinnovo di una terapia o di un piano | Da chiarire sulle terapie; allergie, terapie attive, esenzioni; ultimi risultati; terapie da verificare, prestazioni senza referto e serie interrotte; mancanti di allergie e terapie. |
| Pratica di invalidità o di protesica | Da chiarire; problemi, terapie attive, esenzioni, ausili; ultimi risultati; documenti classificati come referto specialistico, di imaging, esenzione o prescrizione di ausili, o con voci di invalidità o di ausili. |
| Arrivo di un documento nuovo | Il documento con le voci ricavate e, per ogni valore ricavato, il valore precedente della stessa serie; da chiarire su quel documento; poi le righe dell'apertura, esclusa la sezione «Cambiato». Se il documento non è ancora letto, una riga lo dice. |

Ogni data porta il suo ruolo: registrata, iniziata, prescritta, prenotata, eseguita, refertata, misurata, arrivato, documento del, previsto, dal, collaudata. La data d'inizio di una terapia si mostra solo se è diversa dal giorno di registrazione e la terapia non viene da un documento, perché l'importazione usa la data del documento quando l'inizio manca; altrimenti la riga dice «data d'inizio non nota». Lo stato di una prestazione viene dai suoi campi. Le esenzioni dicono sempre «scadenza non registrata» e gli ausili consegnati senza data di collaudo «collaudo non registrato».

Una riga «da chiarire» nasce solo da un confronto fra dati strutturati: una voce di un documento (da rivedere o accettata) e un record diverso della scheda con lo stesso codice ATC o AIC e dose o stato diversi, oppure una diagnosi negata dal documento con lo stesso codice di una diagnosi registrata. La riga mostra le due versioni con le date e le fonti e non ne sceglie una. Le allergie non si confrontano: nessun documento porta oggi un'allergia come dato strutturato.

## Come si misura

Ogni compito ha un banco sintetico chiuso prima di qualunque esecuzione, con l’impronta dei file. Il banco di estrazione elenca i fatti attesi per documento. Il banco di sintesi elenca, per caso e per momento, che cosa deve comparire, che cosa non deve comparire e che cosa va dichiarato mancante.

| Misura | Che cosa conta |
| --- | --- |
| Completezza | Fatti attesi ricostruiti con tutti i campi e con i passi o le righe corretti. |
| Errori che arrivano al medico | Voci o frasi errate che superano la verifica locale senza alcun dubbio. |
| Dati mancanti | Assenze attese che vengono dichiarate, distinte da quelle taciute o rese come negativi. |
| Costo | Tempo per documento o per riepilogo, a motore già caricato e a freddo. |

Ogni motore riceve gli stessi byte. Il confronto fra motori vale per compito. Un motore diventa il predefinito di un compito dopo la misura sul banco e dopo la lettura di un medico sugli errori che restano a revisione conclusa. Per estendere l’acquisizione senza conferma a voci nate da un modello vale la prova dell’ADR 0212. I confronti su documenti di pazienti restano in locale e seguono le decisioni del titolare.

## Decisioni precedenti e destinazione d’uso

Questa decisione completa gli ADR 0211 e 0212 e ne conserva le soglie. Applica alle voci e alla sintesi le citazioni verificate dall’host dell’ADR 0102. Usa le sedi, le ricevute e il lavoro in attesa degli ADR 0089 e 0090 e il confine di uscita degli ADR 0077, 0112 e 0193. Il modello predefinito dell’ADR 0013 resta quello in vigore finché una misura non ne qualifica un altro.

Per l’ADR 0065 la sintesi riporta e cita. Non formula diagnosi, non suggerisce terapie e non ordina i problemi per gravità. La descrizione del prodotto può nominare il riepilogo con le fonti e i momenti effettivamente consegnati.
