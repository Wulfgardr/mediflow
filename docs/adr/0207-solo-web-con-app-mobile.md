# ADR 0207: solo Web avviato dal launcher, con l'app per iPhone e iPad

Data: 2026-11-29. Stato: **Accepted** (decisione di Leonardo del 29/11/2026).
Riferimenti: WUL-987, [ADR 0200](./0200-web-standard-launcher-e-ritiro-app-desktop.md), [ADR 0204](./0204-servizio-locale-della-voce.md), [ADR 0048](./0048-apple-shared-client-architecture-and-home-base-runtime.md).

## Contesto

L'ADR 0200 ha deciso il 25/11/2026 che il Web locale è l'unica applicazione desktop e ha previsto il ritiro del client Rust/GPUI e dell'app per Mac in PR successive, ordinate e reversibili. L'ADR 0204 ha poi estratto la voce locale da GPUI in un servizio autonomo, avviato dal launcher, che era il prerequisito bloccante.

Il 29/11/2026 la misura del filone di sottrazione (WUL-987) ha mostrato che, senza togliere superfici, si toglie fra lo 0,6% e il 2,3% del codice scritto a mano. Il client GPUI da solo vale circa 132.000 righe fra sorgenti e test, su 709.990.

## Decisione

Leonardo, 29/11/2026: «Leviamo i client nativi. Rimane solo web, che ovviamente viene avviato da launcher, che magari si occupa di fare da "faro" per il collegamento con la versione mobile.» Sulle due domande aperte ha precisato che l'app per iPhone e iPad resta e che la 0.9.1 esce solo Web, con l'app mobile.

1. **Il prodotto è l'applicazione Web avviata dal launcher** su macOS, Windows e Linux.
2. **L'app per iPhone e iPad resta**, con la libreria condivisa e ciò che le serve: `MediFlowCore`, rete verso il computer dello studio, Bonjour, abbinamento e contratto `/api/v1`.
3. **Il client Rust/GPUI esce per intero** dal repository, con test, confronto JavaScript/Rust, packaging, workflow CI, script, selezioni e documenti operativi.
4. **Il target Mac dell'app Swift (`MediFlowMacApp`) esce**, con ciò che esiste soltanto per lui.
5. **La rimozione entra in main adesso**: la candidata 0.9.1 si rifà senza GPUI e senza l'app per Mac.

## Conseguenze

- Il codice ritirato resta nella storia Git; ADR, changelog e release già pubblicate restano come sono.
- Ciò che il Web usava sotto la cartella GPUI si sposta nel Web: le fixture dei corpi di rete in `lib/fixtures/local-host-wire/`, i PDF dei limiti dei glifi in `components/test-support/pdf-limits/`, i casi degli endpoint Ollama in `lib/ai-providers/fixtures/`, il generatore dei font statici in `scripts/fonts/` e le attribuzioni della voce in `native/local-voice/bin/NOTICE`.
- Le route e i moduli del server che servivano solo a GPUI (login del client locale, comandi degli ambulatori, ricevute del ripristino, catalogo protesico per documenti) restano finché un lotto dedicato non li toglie con prove sul confine reale, perché toccano sessioni, audit e backup.
- Note di rilascio, claim e contratto della 0.9.1 si aggiornano con l'uscita, a cura di chi la coordina.

## Questioni aperte

- **La libreria condivisa senza il Mac.** Viste, adattamenti, colori e test solo Mac di `MediFlowAppleShared` diventano codice morto quando esce il target Mac; si tolgono in un lotto successivo, misurato.
- **Il launcher come «faro» per il mobile.** Leonardo indica la direzione: il launcher, oltre ad avviare il Web, aiuta il telefono a trovare e raggiungere il computer dello studio. Oggi esistono il proxy HTTPS LAN (`scripts/local-api-tls-proxy.mjs`), l'abbinamento con QR (WUL-951) e la scoperta Bonjour nell'app mobile. Che cosa debba fare il launcher in più, e con quali limiti, va progettato.
