# MediFlow

<img src="./docs/design/punto-inchiostro/icona/punto-giorno.svg" width="100" alt="Icona di MediFlow">

MediFlow è una cartella clinica gratuita e a codice aperto per l'ambulatorio e la medicina territoriale. L'ho iniziata per il mio lavoro. Volevo aprire una scheda e ritrovare quello che avevo scritto la volta prima, insieme ai documenti ed ai controlli ancora da fare.

Oggi puoi usare MediFlow dal browser sul computer che ospita l'archivio. Dalla scheda registri la visita nel diario e ritrovi terapie, misure, prescrizioni ed allegati. Puoi lavorare anche senza AI. Se la abiliti, ti aiuta a leggere i documenti e a preparare proposte da rivedere. Le decisioni cliniche restano tue.

[Provalo](#provalo) · [Manuale](./docs/MANUALE.md) · [Mappa del codice](./docs/repository-topology.md)

## Stato della versione

La [0.9.0](https://github.com/Wulfgardr/mediflow/releases/tag/v0.9.0) è l'ultima versione pubblicata. Sto preparando la 0.9.1 per il browser, con un programma di avvio locale per Mac, Windows e Linux. Nel codice resta l'app per iPhone e iPad.

Per usare MediFlow in ambulatorio, il professionista o l'organizzazione responsabile deve valutare l'installazione e i flussi di lavoro. Le note di ogni versione indicano cosa è stato collaudato.

## Cosa fa

<details>
<summary>Scheda, documenti ed attività dell'ambulatorio</summary>

Nella scheda trovi identità ed allergie. Il diario conserva l'autore e lo storico delle voci. Puoi seguire lo stato di terapie, controlli e prescrizioni, importare una cartella di documenti e rivedere identità e copertura dell'importazione.

Agenda e moduli territoriali aiutano ad organizzare l'attività. Il modulo Lombardia prevede il passaggio verso SISS, portali e PRREG. La dettatura usa whisper in locale. Il [manuale](./docs/MANUALE.md) spiega anche come [aggiornare AIFA](./docs/MANUALE.md#catalogo-farmaci-aifa) e [gestire le fonti personali della protesica](./docs/MANUALE.md#fonti-personali-della-protesica).

</details>

<details>
<summary>Funzioni AI e collegamenti alle chat</summary>

Il quadro del paziente, la sintesi dei documenti e l'import assistito preparano proposte da rivedere. Per le prove su dati sintetici, il [registro della 0.9.1](./docs/quality/intelligence/registro-0.9.1.json) indica revisione, modello, misure e stato di qualifica. Nelle prove del 14 novembre 2026 solo l'import assistito è rientrato nei limiti di tempo e memoria.

I collegamenti a Claude, Codex e ChatGPT hanno perimetri di accesso distinti. Consulta i [limiti noti](./docs/known-limitations.md) per capire quali percorsi sono stati provati e cosa richiede ancora una verifica.

</details>

## Dove stanno i dati

Ho scelto il computer che ospita MediFlow come sede dell’archivio. Prima della scrittura, i campi sensibili vengono cifrati lato client. MediFlow cifra alcuni campi, non il database.

Un invio a un servizio remoto richiede una funzione prevista e documentata, configurazione esplicita e controlli sui dati. Le copie complete comprendono documenti incorporati ed allegati. Per recuperare un originale conservato all'esterno, serve che la copia possa ancora leggerlo. [Sicurezza e dati](./SECURITY.md)

## Provalo

Per provare la versione pubblicata, parti dalle [istruzioni della 0.9.0](https://github.com/Wulfgardr/mediflow/blob/v0.9.0/README.md#provalo). Prima di aggiornare un archivio esistente, prepara il backup completo cifrato, il kit e la chiave di recupero.

Se vuoi sviluppare sul ramo principale, parti dalla [guida per contribuire](./CONTRIBUTING.md). Usa un archivio di prova con dati sintetici.

## Per chi sviluppa

La [mappa del codice](./docs/repository-topology.md) parte dai compiti dell'applicazione. Da lì puoi risalire all'[architettura](./ARCHITECTURE.md), ai contratti ed alle decisioni. L'[indice della documentazione](./docs/README.md) raccoglie anche le guide per chi usa MediFlow.

## Sviluppo assistito

Progetto MediFlow e ne seguo la direzione. Gli agenti Codex e Claude Code scrivono gran parte del codice su mie istruzioni. Intento, architettura, prove richieste e condizioni del merge restano sotto la mia responsabilità.

Nella [pagina sullo sviluppo assistito](./docs/development-usage.md) trovi i ruoli, i modelli usati e i consumi che sono riuscito ad attribuire al progetto. I [crediti](./CREDITS.md) raccolgono fonti e licenze.

## Licenza

MediFlow è distribuito con [licenza MIT](./LICENSE). Hardware, modelli e servizi di terzi possono avere costi propri.
