---
summary: "Guide for writing and running property-based tests with fast-check in MediFlow."
read_when:
  - "Writing or updating *.property.test.ts files."
  - "Reproducing or fixing a minimized counterexample from fast-check."
---

# Test basati su proprietà

Le proprietà verificano invarianti generali su input sintetici generati con `fast-check`, affiancando i test di regressione su esempi singoli.

## Dove vivono e come si eseguono

- Ogni file di proprietà sta accanto al modulo sotto test con suffisso `.property.test.ts` (per esempio `lib/worklist-todo.property.test.ts`).
- Comando dedicato (crea e rimuove automaticamente una `MEDIFLOW_DATA_DIR` sintetica temporanea):

```bash
npm run test:properties
```

- I file `lib/**/*.property.test.ts` sono inclusi anche in `npm run test:unit`, quindi la CI li esegue automaticamente nel job `web-core` senza un workflow separato.

## Come scrivere una proprietà

- Usa `node:test`, `node:assert/strict` e `fast-check`.
- Nessun commento nel codice (il ratchet `npm run check:new-comments` è attivo).
- Genera solo dati sintetici in memoria: niente PHI, niente nomi di persone o strutture reali, nessuna rete, nessun accesso all'archivio clinico.
- Costruisci input validi per costruzione (`.map()`, `.chain()`) evitando `.filter()` ad alto scarto.
- Non leggere l'orologio di sistema (`Date.now()`, `new Date()` senza argomenti): genera timestamp UTC espliciti in un intervallo fissato.
- Per difetti di sicurezza (autenticazione, sessioni, permessi, cifratura), scrivi solo proprietà difensive sulla versione corretta: uso ordinario e diniego previsto.

## Semi, casi e tempo massimo

- **Seme fisso di default:** ogni file definisce un `DEFAULT_SEED` intero esplicito per garantire esecuzioni riproducibili su PR e CI.
- **Esplorazione locale:** esegui con seme casuale o numero di casi maggiore tramite variabili d'ambiente:

```bash
MEDIFLOW_PROPERTY_SEED=random MEDIFLOW_PROPERTY_NUM_RUNS=500 npm run test:properties
```

- **Budget predefiniti:**
  - Funzioni pure sincrone (parser, date, validatori, normalizzatori): `numRuns: 100–150`, `interruptAfterTimeLimit: 5000`.
  - Proprietà asincrone con Web Crypto (`asyncProperty`): `numRuns: 40`, `interruptAfterTimeLimit: 10000`.
- **Controesempi minimizzati:** quando `fast-check` trova un fallimento, stampa `Seed`, `Path` e `Counterexample` ridotto. Prima di chiudere la correzione, conserva il controesempio nel test di regressione del modulo (o in `examples` di `fc.assert`) così non può più regredire con alcun seme futuro.

## Registro dei difetti

`docs/difetti/registro.json` lega ogni difetto corretto alla classe di invariante che lo cattura e alla proprietà che lo prova.

- `classi`: le classi `K1`…`K14`, ciascuna con l'invariante, le condizioni bloccanti (1–6) che protegge, le proprietà nel formato `file#titolo del test` e i modelli TLA+ in `docs/formal/`.
- `difetti`: un elemento per commit di correzione, con `stato` `provato` (richiede una proprietà della propria classe e il seme che la rende rossa sul codice prima della correzione), `non_catturato` o `fuori_portata` (richiede un `motivo`).
- Ogni nuovo file che importa `fast-check` va citato da almeno una classe.

`npm run check:defect-registry` verifica file, titoli dei test e modelli citati; con `-- --base-ref origin/main`, come in `repository-guards`, rifiuta anche una classe che perde tutte le proprietà e un difetto provato che sparisce o cambia classe. `-- --verify-commits` controlla in locale che ogni commit sia nella storia.
