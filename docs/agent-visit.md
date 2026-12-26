# Deposito della visita da un client agente

Il client deposita una visita cifrata nella cassetta di MediFlow. La ricevuta
conferma il deposito. La scheda Web sbloccata verifica l’identità nei PDF e
mostra la visita in «In arrivo». Nota, trascrizione, PDF, terapie,
prestazioni, diagnosi, esenzioni ed osservazioni entrano in cartella solo con
il gesto del medico ([ADR 0195](./adr/0195-materiale-dell-agente-dopo-il-gesto-del-medico.md)).

Il contratto è [ADR 0190](./adr/0190-mandato-agenti-e-cassetta-della-visita.md).
Il client richiede Node 24 e le dipendenze della checkout. I comandi seguenti
si eseguono dalla radice della repository.

## Collegare il client

In MediFlow, sbloccare con la credenziale dell’account, aprire Impostazioni, Agenti e creare
un mandato fino a 24 ore. Il PIN conferma il mandato, che indica operazioni,
fornitore del modello e autorizzazione ad inviare dati clinici al fornitore.
Per un fornitore esterno l’autorizzazione parte spenta: senza, la pagina non crea
il mandato e il server rifiuta il collegamento.

Collegare Codex e Claude come due agenti distinti, ciascuno con il proprio
`agentRef` e un mandato del proprio fornitore (`openai` o `anthropic`). Dalla chat
di Claude, `deposita` ed `esito-conferma` usano solo l’`agentRef` di Claude. Nella
pagina Agenti «Rinnova ora» e «Revoca» valgono per il solo agente scelto. Dopo la
revoca di Claude, MediFlow rifiuta anche le sue richieste di esito. Il controllo
vale per la credenziale: usare da Claude l’`agentRef` di Codex lo aggirerebbe.
Claude si ferma con «Revoca» in «App collegate», oppure revocando in «Mandati» il
mandato usato per approvarlo. In questo caso si fermano tutte le app approvate con
quel mandato e la conferma le nomina. Un vecchio collegamento esterno senza
consenso non si rinnova a mano: va revocato e ricollegato.

```sh
npm run agent:visita -- collega --origine http://127.0.0.1:3000 --nome "Fine visita"
```

Usare l’origine dell’istanza locale aperta. Il comando restituisce `requestId`
e `code`. Confrontare il codice nella pagina Agenti ed approvarlo, poi eseguire:

```sh
npm run agent:visita -- completa --richiesta UUID-DELLA-RICHIESTA
```

Conservare `agentRef` dalla ricevuta. Dopo lo sblocco con PIN o passphrase, o dopo
«Rinnova accesso» riuscito, o con «Rinnova ora» nella pagina Agenti, il client registrato può ritirare il mandato di 24 ore. «Blocca», la revoca
in Agenti o la scadenza del mandato interrompono l’accesso. «Esci», il blocco per inattività, la
chiusura del browser e il riavvio del server non lo interrompono.

Se MediFlow introduce un permesso dopo il collegamento, la pagina Agenti lo
mostra accanto all’agente. Il medico lo autorizza con il PIN, senza ripetere
l’abbinamento, e vale dalla visita successiva.

```sh
npm run agent:visita -- ritira --agente UUID-AGENTE
```

`deposita` ritira il mandato da sé se quello in uso è scaduto o il server lo
rifiuta. In MCP, il comando esplicito è `mediflow_ritira_mandato`.

Il token rimane in un file privato 0600,
fuori dalle cartelle sincronizzate. Il client usa soltanto HTTP loopback,
senza cookie, PIN o accesso diretto al database. La scadenza del token non
supera quella del mandato. Revoca e blocco manuale impediscono nuovi depositi.

Tutti i comandi accettano `--credenziali /percorso/privato` per scegliere la
cartella delle credenziali e dello stato di ripresa. Usare la stessa cartella
per tutto il collegamento e per i depositi successivi. La cartella deve essere
privata (0700), fuori da Documenti, Scrivania e dalle cartelle cloud.

## Depositare e riprendere

Preparare `estrazione-preparata.json` nel formato
`mediflow.dossier_prepared_extraction.v1`. Il client riusa fatti, citazioni,
nomi dei PDF ed hash già presenti nel file. I PDF devono trovarsi accanto
all’estrazione ed avere gli hash dichiarati. La trascrizione è facoltativa.

Prima del primo tentativo, il chiamante assegna alla visita un UUID e lo salva
nel proprio stato. Lo stesso UUID identifica ogni ripresa della stessa visita.

```sh
npm run agent:visita -- deposita --agente UUID-AGENTE --estrazione /visita/dossier/estrazione-preparata.json --cf - --visita UUID-VISITA
npm run agent:visita -- riprendi --agente UUID-AGENTE --visita UUID-VISITA
```

Con `--cf -` il client legge il CF da stdin fino alla chiusura dello stream,
senza inserirlo negli argomenti del processo.

Aggiungere `--trascrizione /visita/trascrizione.txt` se presente. Dopo una
risposta persa o un’interruzione, `riprendi` riusa le buste cifrate già salvate.
Cambiare file o identità richiede una nuova visita, anziché riusare il suo UUID.
Il client rifiuta file SQLite, link simbolici e PDF con hash diversi.

La ricevuta `closed` conferma che la visita è stata depositata nella cassetta
cifrata. Quando la scheda è sbloccata, MediFlow controlla le visite in attesa
e verifica che il codice fiscale dei PDF coincida con un’unica scheda.
Nei depositi con codice, CF discordanti, mancanti o ambigui bloccano la visita.

In «In arrivo» puoi leggere nota e trascrizione, aprire i PDF, confrontare i
dati della scheda con le proposte e applicare una visita o tutte quelle senza
dubbi. Nulla della visita entra in cartella prima di questo gesto o della
conferma nativa.

## Depositare senza codice fiscale

Se il codice manca o non è certo, la visita si deposita lo stesso e la scheda la
sceglie il medico.

```sh
npm run agent:visita -- deposita-senza-codice --agente UUID-AGENTE --visita UUID-VISITA --data 2026-12-07 --nota /visita/nota.txt --trascrizione /visita/trascrizione.txt
```

- `--data` è il giorno della visita, obbligatorio e non futuro. È la data con cui
  nota e trascrizione entrano in scheda, anche se il deposito avviene dopo.
- Serve almeno uno fra `--nota` e `--trascrizione`: file `.txt` in UTF-8, non
  vuoti. PDF e proposte strutturate non si depositano con questo comando.
- `--sostituisce UUID` ritira un deposito in attesa. Una visita senza codice si
  può sostituire con una che ha il codice, e viceversa.
- `riprendi` vale come per gli altri depositi. Data o testi diversi con lo stesso
  UUID sono rifiutati.

MediFlow annuncia nel contesto dell’agente `identityTypes: ["cf", "none"]`. Se
l’annuncio manca, il comando non apre la visita e risponde
`AGENT_READER_OUTDATED` con «Aggiorna MediFlow».

In «Da decidere» la visita si chiama «Paziente senza codice fiscale». La
schermata mostra i nomi letti nella trascrizione, o nella nota se la
trascrizione manca, ciascuno con la sua frase. Il medico cerca fra le schede
dell’ambulatorio attivo e indica quella giusta: nessuna è proposta, neanche
quando il nome corrisponde a una sola. Se nel testo c’è un codice fiscale valido
la schermata chiede prima di chi è.

Se la persona non ha una scheda, il medico la crea dalla visita: nome, cognome e
data di nascita, o l’anno stimato se la data non è nota. Un nome intero e una
nascita letti nel testo si possono usare con un pulsante. Se la stessa frase o
quella prima nominano un familiare o un accompagnatore, compare un avviso e il
pulsante manca. Se lo nomina solo la frase dopo («La figlia riferisce tosse»),
l’avviso compare e il pulsante resta. L’avviso compare anche con «accompagno»,
«lo assisto», «curatore», «assistente sociale» o «porto i bambini». Le schede con un nome simile si vedono
prima di creare. La scheda e la visita entrano insieme: se la registrazione non
riesce, la scheda non resta. Se MediFlow non risponde il pulsante diventa
«Riprova»: una visita già registrata non si registra di nuovo.

Limiti da conoscere:

- Una visita entrata nella scheda sbagliata non si sposta con un comando.
- La conferma nativa non si apre per queste visite. Se un agente la chiede lo
  stesso, la richiesta occupa il posto per 60 secondi e nel frattempo le altre
  visite ricevono `unavailable`.
- La scelta della scheda resta in memoria: il blocco e la chiusura la cancellano.
- Un nome si trova solo dopo parole come «signor», «paziente», «visito» o «si
  chiama», e solo con le maiuscole. Per esempio «Visita a Xdemo Zcase» non dà
  nomi: il medico lo scrive nella ricerca.
- Un codice si riconosce intero, minuscolo, con le cifre in parole o diviso da
  spazi, trattini semplici, punti e virgole. Con altri segni, compitato lettera
  per lettera o con numeri come «duecentocinque» non si riconosce: la schermata
  non fa la domanda.
- Da un nome letto, l’ultima parola diventa il cognome, con la particella che la
  precede («De Xset»). Con due cognomi o con il cognome per primo il medico
  corregge i campi.
- La nascita si legge dopo «nato», «data di nascita» o «classe», con il giorno e
  l’anno in cifre. «Ha 78 anni» non dà un anno. Un anno prima del 1850 non si
  propone.
- Chi accompagna, nominato in altri modi o più lontano, può essere proposto senza
  avviso: «Visito un neonato. La signora Xone Casoy lo tiene in braccio.» o «Porto
  la bambina. Sono Xone Casoy.». Anche «L’accompagno io» non dà avviso.
- Una persona già in archivio con un nome scritto in modo diverso non compare fra
  le schede simili.

## Leggere l’esito nella chat

Per sapere com’è finita la visita usa l’identificativo della ricevuta di
deposito. La lettura non richiede di aprire il riquadro di conferma.

```sh
npm run agent:visita -- esito-conferma --agente UUID-AGENTE --riferimento UUID-VISITA
```

La CLI restituisce `status` e, se presente, `outcome`. Leggi `outcome.stato`
e i conteggi delle voci secondo [ADR 0191](./adr/0191-conferma-da-chat-e-cassetta-senza-finestra.md).
Le voci già in scheda sono contate a parte. Se ci sono correzioni, vale ciò
che è in scheda. Per una visita parziale, finisci in «Da decidere».
Se manca `outcome`, il server è di una versione precedente. Chiudi e riapri
MediFlow. Una risposta non valida interrompe la lettura.

## Trasporto MCP del plugin Ambulatorio

Leggi l’esito in `content`. Se il client mostra anche una scheda, usa
`structuredContent` per i dati dell’operazione. I tre canali MCP descrivono
il passo successivo in `_meta["mediflow/workflow"]`, senza ripetere dati del
paziente o codici di consegna.

| Campo | Come usarlo |
| --- | --- |
| `version` | La versione corrente è `1`. |
| `channel` | `headless` per le operazioni locali, `desktop_chat` per la [chat abbinata](./desktop-chat.md), `visit_agent` per il deposito da agente. |
| `state` | Distingue, per esempio, la selezione vuota (`empty`) da una lettura parziale (`partial`). |
| `next` | Identifica l’azione proposta al client. |
| `hint` | Spiega a chi legge come proseguire. |

Dopo `deposited` apri **Da decidere** in MediFlow. La ricevuta attesta il
deposito. Se la risposta si è persa, usa `mediflow_riprendi_visita` con lo
stesso UUID per completare il deposito con le buste già preparate.
Per conoscere la decisione del medico chiedi l'esito con l'identificativo
della visita, come descritto di seguito.

La conferma resta in MediFlow. Un client che non riconosce la versione
può mostrare il testo e lasciare la decisione a chi lo legge.


## Conferma di una singola visita su macOS

Nel profilo Mac di prova, l'istanza locale va avviata con il riquadro nativo
firmato e con una scheda Web sbloccata sullo stesso archivio. Il componente
si compila da `native/AgentVisitConfirmation`. Chi prepara la distribuzione
firma l'eseguibile con Hardened Runtime e identificatore
`com.mediflow.agent-visit-confirmation`, poi configura nel runtime proprietario
`MEDIFLOW_VISIT_CONFIRMATION_HELPER` con il percorso assoluto e
`MEDIFLOW_VISIT_CONFIRMATION_HELPER_SHA256` con lo SHA-256 successivo alla firma
e `MEDIFLOW_VISIT_CONFIRMATION_HELPER_CDHASH` con il valore `CDHash` della firma
macOS. Il proprietario della scrittura verifica la firma del processo
all'apertura del canale e quando riceve la conferma.

Dalla chat, `mediflow_apri_conferma_visita` riceve il `visitId`.
Quando MediFlow mostra il piano, controlla il paziente e le proposte, poi
seleziona «Conferma la visita» per Touch ID o Apple Watch. «Usa la password
del Mac» apre il dialogo di sistema con un vincolo sulla password dell'account.
MediFlow valuta il vincolo `devicePasscode` con LocalAuthentication e riceve l'esito.
Il server MCP del plugin usa il collegamento della visita depositata.
`mediflow_esito_conferma_visita` riceve il visitId e il `reference` restituito
dalla prima chiamata, che è l'identificativo della visita. La CLI usa anche
l'identificativo dell'agente. Il campo `status` conserva quattro valori.

- `waiting`: nessuna voce è stata decisa;
- `applied`: tutte le voci sono state tenute senza correzioni. Una voce già
  in scheda non viene scritta di nuovo;
- `not_applied`: nessuna voce è stata tenuta, perché il medico ha scartato la
  visita o tutte le sue voci;
- `unavailable`: il riquadro non si può aprire ora, oppure l'esito va
  verificato in MediFlow. Succede se la visita è decisa in parte, ha voci
  corrette o scartate, è stata sostituita, non è completa, non è riconosciuta
  o è stata registrata da una versione precedente.

L'esito si può chiedere anche dopo un riavvio o un nuovo sblocco. Contano le
decisioni prese su quel deposito. Dopo il ripristino di una copia MediFlow può
non riconoscere la visita e rispondere `da_verificare`: guarda prima la scheda
del paziente. Se il riquadro è indisponibile, riprendi da «Da decidere».

Per aprire il riquadro dalla CLI usa questo comando.

```sh
npm run agent:visita -- apri-conferma --agente UUID-AGENTE --visita UUID-VISITA
```

## Seduta del giorno

In **Da decidere → Seduta del giorno**, scegli la cartella `ambulatorio-AAAAMMGG`
del kit. MediFlow legge i manifest di visite e sedute e le trascrizioni
nella cartella scelta. La cronologia mostra l'ora della visita e l'ora del
file per PDF e promemoria ricetta identificati nel manifest. I riferimenti ai
tratti di terzi compaiono a parte. Se il manifest segnala tratti di terzi da
verificare o separati, il dettato della visita resta fuori dal vassoio.

Il browser sbloccato confronta gli indizi con le schede attive dell'ambulatorio.
Per ogni proposta mostra gli indizi e indica quando più schede sono
compatibili. Il medico può collegare un tratto o scartarlo. Il collegamento
apre la scheda dalla cronologia e non registra una voce clinica. Le decisioni
restano cifrate nel browser, per utente e archivio. Se si importa di nuovo la
stessa giornata, le decisioni dei tratti invariati vengono conservate.

Il kit tiene i tratti senza codice fiscale nella sua cartella locale e non li
deposita nella cassetta. La vista usa la trascrizione disponibile e i riferimenti
ai documenti, senza leggere le registrazioni audio o il contenuto dei PDF.
