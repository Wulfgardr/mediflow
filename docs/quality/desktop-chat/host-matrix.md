---
summary: "Che cosa è provato del pacchetto della chat desktop in locale, che cosa resta da osservare in Claude Desktop e in Codex dentro ChatGPT, e i passi della seduta."
read_when:
  - "Preparando o registrando la seduta nelle due app desktop."
  - "Cambiando il pacchetto, i manifest o la carta della chat desktop."
---

# Chat desktop: matrice degli host

Stato al 3 dicembre 2026 per il pacchetto `mediflow-desktop` 0.1.0. Tutte le prove usano dati inventati ed archivi temporanei. Nessuna prova di questa pagina ha aperto Claude Desktop o ChatGPT, né letto le loro configurazioni. [Istruzioni](../../desktop-chat.md) · [ADR 0209](../../adr/0209-chat-desktop-e-proiezione-clinica.md) · [ADR 0160](../../adr/0160-mediflow-in-desktop-chat.md)

## Provato in locale

| Comportamento | Prova | Come |
| --- | --- | --- |
| Lo stesso ingresso produce gli stessi byte. Il registro copre ogni file del server. Un byte cambiato o un file aggiunto ferma l’avvio. | `lib/desktop-chat/package.test.ts` | Due creazioni confrontate, manomissione di una copia installata, avvio rifiutato con messaggio fisso. |
| Nessuna chiave, token, codice fiscale o percorso personale nei file del pacchetto, salvo i percorsi dichiarati in `runtime.json` e il comando del manifest. Nessun codice del vecchio deposito con codice fiscale. | `lib/desktop-chat/package.test.ts` | Scansione dei byte del `.mcpb`. |
| I manifest di Claude e di Codex avviano gli stessi file. | `lib/desktop-chat/package.test.ts` | Confronto dei file del server nei due pacchetti. |
| Installazione senza chiavi, collegamento, aggiornamento fra due pacchetti diversi, revoca, rimozione. Versione ed impronta verificate ad ogni passo. Il collegamento non passa al pacchetto nuovo. Dopo la rimozione non restano credenziali. | `lib/desktop-chat/package.test.ts` | `.mcpb` estratto in una cartella temporanea ed avviato con il comando del manifest contro le rotte reali e SQLite. |
| Senza collegamento o con mandato revocato il catalogo contiene la sola navigazione. Con il mandato contiene i cinque strumenti. | `lib/desktop-chat/stdio.test.ts`, `lib/desktop-chat/package.test.ts` | `tools/list` su stdio. |
| `resources/read` restituisce la carta con tipo `text/html;profile=mcp-app`, policy a sole impronte e nessuna origine ammessa. | `lib/desktop-chat/stdio.test.ts`, `lib/desktop-chat/card.test.ts` | Lettura su stdio e ricalcolo delle impronte. |
| La carta mostra soltanto i risultati del contratto chiuso. Un campo in più o un testo con markup dà «Non disponibile». | `lib/desktop-chat/card.test.ts` | Venti risultati alterati. |
| La carta resa in un browser mostra codice, fatti e ricevuta. Si usa da tastiera, porta il fuoco sul titolo dopo un gesto, segue il tema dell’host, deposita in «Da decidere», toglie i fatti a rilascio revocato e dopo cinque minuti senza gesti. Nessuna richiesta di rete e nessuna violazione della policy. | `e2e/desktop-chat-package.spec.ts` | Pacchetto installato, Web costruito, host sintetico con cornice isolata e protocollo MCP Apps `2026-01-26`. Catture nei temi giorno e grafite. |
| Sul filo non compaiono nome, codice fiscale, identificativi di archivio o nomi locali di farmaci e diagnosi. | I tre test sopra | Confronto con sentinelle su stdout, stderr e risorsa. |

L’host sintetico non è una delle due app. Prova il documento della carta ed il suo protocollo, non il renderer, i permessi o la conservazione di Claude Desktop e di ChatGPT.

## Da osservare nelle app

| Superficie | Installazione | Strumenti chiamati | Carta inline | Conservazione dell’host |
| --- | --- | --- | --- | --- |
| Claude Desktop, chat | Da osservare | Da osservare | Da osservare | Da osservare |
| Codex locale in ChatGPT.app | Da osservare | Da osservare | Da osservare | Da osservare |
| Chat e Work locali in ChatGPT.app | Da osservare, se l’account offre il pacchetto | Da osservare | Da osservare | Da osservare |
| Thread ospitati | Non previsto: il server resta sulla postazione | | | |

Punti da guardare per primi:

- **Node in Claude Desktop.** Il manifest dichiara un server Node con il percorso assoluto di Node 24 scelto alla creazione. Se l’app avvia un altro Node, il server si ferma con «Collegamento a MediFlow non disponibile». Va annotato quale eseguibile parte.
- **Permesso dell’host e consenso clinico.** Il permesso per lo strumento nell’app ed il consenso sui dati in MediFlow sono due gesti distinti. La seduta li registra separati.
- **Carta in Codex.** La matrice storica dell’ADR 0160 riporta difetti di rendering nella build precedente: salto della conversazione al clic, ricevuta JSON visibile, fasce laterali. Vanno riosservati sulla build installata.
- **Strumenti chiamati dalla carta.** La carta chiede all’host `mediflow_bozza_visita` e `mediflow_apri`. Se l’host non inoltra le chiamate della vista, la carta mostra «Non disponibile» ed il deposito si chiede alla chat.

## Seduta

Su un archivio inventato, in un profilo dell’app isolato ed in una cartella di lavoro vuota.

1. Disattiva in quel profilo gli ingressi precedenti con accesso ai file o al codice fiscale: plugin Ambulatorio, kit locale, `mediflow-local-ui`, strumenti di shell e di file. La fissazione della revisione e la scadenza delle copie del plugin Ambulatorio restano in [WUL-947](https://linear.app/wulfgardr/issue/WUL-947) e non fanno parte di questo pacchetto.
2. Crea il pacchetto, annota versione, revisione ed impronta. Installa il `.mcpb` in Claude Desktop ed il plugin in Codex. Esegui `verifica` sulle due copie installate.
3. Senza collegamento, controlla che la chat offra soltanto **Apri in MediFlow**.
4. Collega ciascuna app ed approva in **Impostazioni → Agenti**.
5. Per ciascuna app ripeti lo stesso caso: leggi storia, terapie, misure ed un documento. Registra e rivedi una visita in MediFlow. Autorizza la proiezione. Ricevi nota, terapia, controllo e diagnosi. Apri la scheda, correggi una voce e scartane un’altra.
6. Blocca MediFlow, sbloccalo e riavvialo. La conversazione precedente conserva soltanto ciò che ha già letto ed i riferimenti vecchi non aprono nulla.
7. Tieni aperte le due app insieme: un codice di consegna vale per una sola.
8. Aggiorna ad un secondo pacchetto, revoca dalla pagina Agenti, rimuovi estensione e credenziali.

Per ogni riga annota build dell’app, modalità, tipo di account, eseguibile avviato, capacità mancanti, cronologia e canali che non si possono ispezionare. Non conservare credenziali. L’uso su dati clinici reali richiede una decisione distinta.
