# ADR 0220 · Attese dei referti nella lista di lavoro

Stato proposto, 27 dicembre 2026. Riferimento WUL-741.

## Il problema

Un medico aspetta due esami della stessa ricetta e deve fare una telefonata. Ricevuto il primo referto, nella lista devono restare il secondo esame e la telefonata. Se annulla il collegamento del referto, deve ritrovare anche il primo esame. Ricopiare le attese in una seconda lista renderebbe incerto quale delle due correggere.

## Decisione proposta

La lista di lavoro locale può chiedere all’operatore dell’[ADR 0206](0206-operatore-locale-da-riga-di-comando.md) le attese della sede autorizzata. Il comando `attese` legge lo stato corrente. Solo MediFlow decide quando un esame risulta ancora in attesa. L’arrivo del referto non attesta che qualcuno lo abbia valutato.

Il comando è disattivato all’inizio. Il medico autorizza la lettura per l’utente, l’archivio e la sede predefinita al momento della configurazione. La sede selezionata in una scheda del browser può essere diversa. Una nuova configurazione senza la scelta o lo spegnimento dell’operatore revocano l’accesso. Una sede diversa, una generazione diversa dell’archivio o una revoca durante la lettura invalidano l’intera risposta.

La sessione Web locale legge le prescrizioni della sede e i collegamenti ai referti nella stessa transazione. Valgono le regole della scheda anche per una vecchia prescrizione senza righe. Ogni riga ha un riferimento stabile, opaco e distinto. Dopo quattordici giorni interi (336 ore) la lista restituisce la persona, il nome dell’esame e la data da cui parte il conteggio. Per le attese più recenti restituisce solo il numero. La data mostrata è quella di Roma. Per un esame già eseguito vale la data di esecuzione. Se manca, si usa la prima data disponibile tra prenotazione, prescrizione e creazione della voce, escludendo le date future. Il registro dell’operatore conserva l’esito e il numero di righe, senza nominativi o esami.

Se l’autorizzazione manca, un dato è illeggibile o la risposta supera il limite, la lista esterna deve indicare che non ha letto le attese. Un elenco vuoto ha senso solo dopo una lettura completa. Nessun esame confluisce nei promemoria, nei file del riepilogo o nelle notifiche.

## Alternative

- Un’attività locale per ogni ricetta richiederebbe una sincronizzazione e nasconderebbe gli esami rimasti aperti.
- Leggere le schede una per volta richiederebbe molti accessi. Un referto arrivato fra due letture potrebbe falsare il quadro.
- L’accesso da un dispositivo abbinato resta limitato ai permessi già previsti per la singola persona. La nuova funzione è locale.

## Verifica

Con dati sintetici verificare chiusura e riapertura di un solo esame, due omonimi, due sedi, una persona archiviata, soglia di quattordici giorni, revoca e rilettura dopo il riavvio. La consultazione da un’altra applicazione richiede una prova separata.
