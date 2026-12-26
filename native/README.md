<a id="mediflow-universal-apple-app"></a>

# App MediFlow per iPhone e iPad

L’app usa SwiftUI e si abbina al Web locale attraverso il contratto `/api/v1`. Il launcher avvia il Web e gestisce il collegamento all’archivio. Lume è il linguaggio di design attivo.

Qui sono descritti sorgenti e strumenti di sviluppo, non la disponibilità di
una release firmata, notarizzata o pubblicata. La release 0.8.6 distribuisce i
sorgenti; il seguito nativo rimane distinto. Per convenzione, i testi di questa
repository non usano il trattino lungo.

<a id="layout"></a>

## Struttura

- `MediFlowAppleApp/`: il progetto unico da cui costruire i bundle Apple,
  generato in Xcode da `project.yml` tramite xcodegen. Il target app è
  `MediFlowMobileApp` (iOS/iPadOS, device family 1,2, bundle id `com.mediflow.mobile`).
- `MediFlowMac/`: il package SwiftPM, che contiene libreria e test, non
  eseguibili app:
  - `Sources/MediFlowAppleShared/`: il modulo condiviso raccoglie radice SwiftUI
    e modelli di vista (`AppleFoundation/`), rete verso l'home-base, Bonjour,
    pairing, cache, componenti di design `Lume`, elementi di interfaccia Liquid
    Glass facoltativi e primitive del contratto `/api/v1`
    (`APIPatchValue`, `APIVersionConflict`);
  - `Tests/MediFlowAppleSharedTests/`: la suite XCTest.

Nella Fase 0 sono stati rimossi i due precedenti eseguibili SPM
(`MediFlowMac`, `MediFlowMobile`) e ~12k righe della “rich Mac UI” non
montata. La struttura da usare è quindi quella dei target e della libreria
condivisa descritti sopra.

## Che cosa esce dal telefono verso Mappe

«Indicazioni», in Oggi e nella visita, mostra l'indirizzo e chiede conferma.
Solo dopo «Apri Mappe» l'app passa all'app Mappe di sistema quell'indirizzo,
come scritto nella copia della visita: niente nome, codice fiscale o dati
clinici. Da lì vale il trattamento di Mappe. Prima di quel tocco non parte nulla.

<a id="toolchain"></a>

## Strumenti di compilazione

L'app per iPhone e iPad richiede iOS 26. La libreria condivisa resta
compilabile per macOS 13, quindi le API di macOS 26 stanno dietro un controllo
di disponibilità. Le API introdotte da iOS 27 hanno un controllo di
disponibilità, un controllo sulla versione del compilatore e un ripiego per
iOS 26. Per compilare serve Xcode con SDK 26 o successivo.
Le sole Command Line Tools non includono XCTest: `scripts/native-test.sh`
seleziona automaticamente un'installazione completa di Xcode. Quando occorre
indicarla esplicitamente in locale, esporta `DEVELOPER_DIR`:

    export DEVELOPER_DIR=/Applications/Xcode-beta.app/Contents/Developer

<a id="build-and-test"></a>

## Compilazione e test

    # SwiftPM library + tests
    scripts/native-test.sh                      # swift test (auto-selects Xcode)

    # Regenerate the Xcode project + run the guards (structure + entitlements)
    scripts/generate-apple-xcodeproj.sh

    # Build the mobile app
    bash scripts/build-mobile-sim-app.sh

    # XCUITest interaction tests (boots a simulator, drives the tab bar/sections)
    xcodebuild test -project native/MediFlowAppleApp/MediFlowAppleApp.xcodeproj \
      -scheme MediFlowMobileApp -destination 'platform=iOS Simulator,name=iPhone 17 Pro' CODE_SIGNING_ALLOWED=NO

La CI esegue lo stesso percorso in `.github/workflows/apple-native.yml`, con
filtro sui percorsi `native/**`. I controlli
`scripts/check-apple-structure.sh` e
`scripts/check-apple-network-entitlements.sh` falliscono se ricompaiono gli
eseguibili ritirati o radici non usate, oppure se mancano le chiavi per Bonjour
e per la rete locale.

<a id="simulator-build-and-optional-install"></a>

## Compilazione per simulatore e installazione facoltativa

`scripts/build-mobile-sim-app.sh` compila il progetto Xcode tracciato e lo
scheme `MediFlowMobileApp` in Debug, con firma disabilitata. Usa Xcode selezionato
tramite `DEVELOPER_DIR`, quando impostato, richiede SDK iOS Simulator 26 o
successivo e non rigenera mai il progetto. Se sono selezionate le Command Line
Tools, indica un Xcode completo con `DEVELOPER_DIR`, come mostrato sopra.

Il risultato predefinito è
`tmp-ios-sim-dd/Build/Products/Debug-iphonesimulator/MediFlow.app`.
`MEDIFLOW_IOS_DERIVED_DATA` permette di scegliere la directory dei dati di
compilazione; i percorsi relativi sono risolti dalla radice della repository.
Prima di dichiarare il successo, il builder verifica identificativo del bundle,
piattaforma del simulatore ed eseguibile. Solo allora scrive su stdout il
percorso assoluto dell'app; la diagnostica di compilazione e installazione va
su stderr. Se fornito, `MEDIFLOW_IOS_BUNDLE_ID` verifica l'identificativo atteso:
non cambia l'identità dell'app.

Compilare non richiede simulatore, backend, PIN, database o pairing. Installare
richiede invece Node 24 nel PATH, un UDID esplicito e un simulatore iOS
disponibile e già avviato:

    MEDIFLOW_IOS_SIMULATOR_ID=<UDID> bash scripts/build-mobile-sim-app.sh --install

Il builder non avvia, lancia o cancella mai un simulatore. Lo smoke paired usa
questo stesso contratto di installazione prima del setup del backend e delle
modifiche temporanee al pairing, come descritto nel
[runbook dello smoke mobile](../docs/mobile-home-base-smoke.md). Compilazione e
installazione riuscite non attestano login, pairing, comportamento della UI o
distribuzione.

I test di regressione degli strumenti usano su macOS fixture sintetiche
temporanee e sostituti dei comandi Apple e backend: non contattano server né
simulatori.

    node --test scripts/build-mobile-sim-app.test.mjs

<a id="known-limitations-tracked-follow-ups"></a>

## Limiti noti e attività successive

- Il raccordo del contratto reale `/api/v1/network` con `PatchValue` e
  `VersionConflict` in `HomeBasePatientsClient` appartiene al lavoro di Fase 1
  qui richiamato. Per verificarne gli scambi completi di richiesta e risposta
  serve un backend in esecuzione; i soli test locali dei tipi non lo attestano.
