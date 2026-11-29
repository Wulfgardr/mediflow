# Cambio e recupero della passphrase

Chi cambia la passphrase o usa il kit di recupero deve poter riaprire i dati già cifrati. I due involucri, i loro sali e i due verificatori devono appartenere alla stessa generazione anche quando manca la risposta. Il contratto si riferisce all’account nell’archivio corrente. [ADR 0143](../../adr/0143-strong-unlock-credential.md)

## Corrispondenza con il codice

| Passo | Fondamento |
| --- | --- |
| Preparazione | `prepareAccess` in `components/security-provider.tsx` prepara entrambi gli involucri dalla medesima chiave. Il cambio parte dalla chiave dell’archivio aperto. Il recupero parte dalla chiave aperta con il kit. |
| Concorrenza e rotazione | `rotatePassphrase` in `lib/security/pin-change-service.ts` verifica la credenziale pertinente. Un UPDATE condizionale sostituisce i sei campi in una transazione. Una proposta concorrente deve presentare il verificatore ancora corrente al momento della scrittura. |
| Risposta e ripresa | Dopo il commit il servizio conclude il ritiro delle sessioni. Il ritiro può restare senza conferma anche quando il nuovo insieme è già durevole. La prova riapre il file SQLite e usa le primitive di `lib/security/unlock-credential.ts` sui valori riletti. |

Il modello parte dalla generazione g0. Due candidati distinti per g1 rappresentano il cambio ordinario e il recupero concorrenti con le credenziali di g0. Ogni candidato può preparare una proposta. TLC esplora l’ordine delle due preparazioni, il commit, l’interruzione prima o dopo il commit e la successiva osservazione. `OneGeneration` verifica i sei campi durevoli e quelli osservati alla ripresa. `OneWinner` limita a uno i commit delle proposte basate su g0. `OpensCorpus` richiede che entrambe le vie restituiscano la chiave simbolica del corpus. Ogni proprietà ha un mutante distinto. I testimoni raggiungono entrambi i percorsi riusciti, il conflitto, la rilettura della vecchia generazione e la rilettura di quella nuova dopo la perdita della risposta.

## Prova su SQLite e WebCrypto

`npm run verify:formal-models` verifica le impronte e avvia il caso in `lib/security/pin-change-service.test.ts`. Due record sintetici cifrati restano nel file. Prima e dopo la riapertura, il test deriva i verificatori dai segreti del kit previsto, confronta le impronte memorizzate, apre entrambi gli involucri e decifra entrambi i record. Verifica anche i byte del corpus cifrato. Un arresto della preparazione conserva il vecchio kit. Dopo un recupero committato con ritiro delle sessioni non confermato, il kit nuovo apre già il corpus. Cambio e recupero presentati insieme sul medesimo file danno un solo successo. Il test usa entrambe le credenziali del vincitore per aprire nuovamente il corpus. Un mutante del servizio rifiuta anche la sostituzione valida. Il test deve fallire sull’asserzione di commit. Altri due casi esercitano il conflitto e l’interruzione con le porte del servizio.

La premessa è un client che prepara entrambi gli involucri dalla chiave corretta. Le impronte comprendono il produttore Web. Il test usa direttamente le primitive e il servizio, con una porta sintetica per il ritiro Web. TLC tratta la chiave come un simbolo e SQLite come il confine atomico. Sicurezza degli algoritmi, cancellazione delle copie precedenti, guasto fisico del supporto e comportamento dei singoli dispositivi restano fuori da questa prova.
