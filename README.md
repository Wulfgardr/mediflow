# MediFlow

<img src="./docs/design/punto-inchiostro/icona/punto-giorno.svg" width="100" alt="Icona di MediFlow">

MediFlow è una cartella clinica gratuita ed a codice aperto, per l'ambulatorio e per il domicilio. Nasce dal mio lavoro: inizialmente per me, poi, se viene bene, per chiunque faccia lo stesso lavoro. Penso soprattutto ai pazienti che il sistema non vede (senza documenti, senza medico di famiglia) e che tornano, con una storia che deve restare.

Oggi lo usi dal browser, sul computer che tiene l'archivio. Apri la scheda ed hai tutto in una pagina: diario, terapie, misure, prescrizioni ed allegati. Funziona anche senza AI, e se la attivi prepara proposte che rileggi tu. Le decisioni cliniche restano tue.

[Provalo](#provalo) · [Manuale](./docs/MANUALE.md) · [Mappa del codice](./docs/repository-topology.md)

## Stato della versione

Oggi trovi la [0.9.0](https://github.com/Wulfgardr/mediflow/releases/tag/v0.9.0). Sto chiudendo la 0.9.1: è la versione Web, che apri dal launcher su Mac, Windows o Linux, con l'app per iPhone ed iPad nell'aspetto nuovo ([ADR 0207](./docs/adr/0207-solo-web-con-app-mobile.md)).

Per usarlo in ambulatorio, installazione e flussi li deve valutare il professionista o l'organizzazione responsabile. Cosa è stato collaudato lo trovi nelle note di ogni versione.

## Cosa fa

<details>
<summary>Scheda, documenti ed attività dell'ambulatorio</summary>

Nella scheda trovi identità ed allergie, il diario tiene autore e storico delle voci. Segui lo stato di terapie, controlli e prescrizioni, importi una cartella di documenti e controlli a chi appartengono prima di registrarli.

Agenda e moduli territoriali servono ad organizzare l'attività, il modulo Lombardia serve per SISS, portali e PRREG. Su Mac con Apple Silicon la dettatura usa whisper sul computer (l'audio non esce da lì). Nel [manuale](./docs/MANUALE.md) trovi anche come [aggiornare AIFA](./docs/MANUALE.md#catalogo-farmaci-aifa) e [gestire le fonti personali della protesica](./docs/MANUALE.md#fonti-personali-della-protesica).

</details>

<details>
<summary>Funzioni AI e collegamenti alle chat</summary>

Puoi [registrare la visita o trascrivere un file sul Mac](./docs/visita-a-voce.md), sia per una prima visita sia per un paziente che ha già una scheda.

Quadro del paziente, sintesi dei documenti ed import assistito preparano proposte da rivedere nell'app per iPhone e iPad; la scheda Web conserva in lettura i testi già salvati. Per ciascuna il [registro della 0.9.1](./docs/quality/intelligence/registro-0.9.1.json) riporta revisione, modello, misure e stato di qualifica: nelle prove del 14 novembre 2026, su dati sintetici, solo l'import assistito è rientrato nei limiti di tempo e memoria.

I collegamenti a Claude, Codex e ChatGPT hanno perimetri di accesso distinti. Cosa è stato provato e cosa va ancora verificato lo trovi nei [limiti noti](./docs/known-limitations.md).

</details>

## Dove stanno i dati

Ho scelto il computer che ospita MediFlow come sede dell’archivio. Prima della scrittura, i campi sensibili vengono cifrati lato client. MediFlow cifra alcuni campi, non il database.

Verso un servizio esterno parte qualcosa solo con una funzione prevista e documentata, configurazione esplicita e controlli sui dati. Le copie complete comprendono documenti incorporati ed allegati. Un originale conservato fuori dall'archivio si recupera solo se la copia riesce ancora a leggerlo. [Sicurezza e dati](./SECURITY.md)

## Provalo

Per provare la versione pubblicata parti dalle [istruzioni della 0.9.0](https://github.com/Wulfgardr/mediflow/blob/v0.9.0/README.md#provalo). Prima di aggiornare un archivio esistente prepara backup completo cifrato, kit e chiave di recupero, mi raccomando!

Se vuoi sviluppare sul ramo principale parti dalla [guida per contribuire](./CONTRIBUTING.md), con un archivio di prova e dati sintetici.

## Per chi sviluppa

La [mappa del codice](./docs/repository-topology.md) parte dai compiti dell'applicazione, da lì risali all'[architettura](./ARCHITECTURE.md), ai contratti ed alle decisioni. Nell'[indice della documentazione](./docs/README.md) ci sono anche le guide per chi usa MediFlow.

## Sviluppo assistito

MediFlow lo progetto e lo dirigo io. Gran parte del codice la scrivono gli agenti Codex e Claude Code su mie istruzioni. Intento, architettura, prove richieste e merge restano miei.

Nella [pagina sullo sviluppo assistito](./docs/development-usage.md) trovi ruoli, modelli usati e consumi che sono riuscito ad attribuire al progetto, compresi Mythos (con il Cyber Verification Program di Anthropic) e Daybreak Blue (con il Trusted Access for Cyber di OpenAI), che uso per le prove di sicurezza. Fonti e licenze sono nei [crediti](./CREDITS.md).

## Licenza

MediFlow è distribuito con [licenza MIT](./LICENSE). Hardware, modelli e servizi di terzi possono avere costi propri.
