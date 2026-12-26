# ADR 0214. Raccordo clinico in lettura con l’operatore locale

Proposta del 21 dicembre 2026. Riferimenti agli ADR 0202, 0206 e 0212.

1. **Accesso.** Ogni invocazione legge una richiesta JSON da stdin e restituisce una risposta su stdout. Usa login Web sul loopback, chiave sbloccata, prova del client e audit di `raccordo`. Le letture cliniche usano il client Web. Nessuna scrittura clinica. Con `--credenziali-stdin` la richiesta va nel campo `paziente` accanto a `segreto`.
2. **Identità.** Nome, cognome e nascita esatta devono coincidere con una sola scheda attiva della sede. Per `none` la scheda deve dichiarare quel tipo ed essere senza codice. Negli altri casi si verifica anche l’identificativo secondo le regole del tipo. Duplicati, campi bloccati, identità o versione mutate interrompono la lettura. `subject_ref` è un HMAC con chiave casuale locale (0600) su utente, sede, generazione, scheda e identità. È stabile tra accessi dello stesso operatore e cambi di slot. Ogni uso richiede una nuova sessione autenticata e la verifica della scheda. La perdita della chiave richiede una nuova risoluzione.
3. **Contesto.** Ogni richiesta ammette `expected_site_id` e `expected_archive_generation` facoltativi. La risposta riporta `site_id` e `archive_generation` quando verificati. La verifica si ripete prima della consegna. La revisione del software è `revision` per capabilities e `source_revision` nelle letture. I rifiuti usano `status` con `invalid_request`, `locked`, `unavailable`, `site_changed`, `archive_changed`, `ambiguous` o `not_found`. Solo `matched` restituisce il riferimento da usare, il tipo e `certainty` (`verified_identifier` o `exact_demographics`).
4. **Copertura.** `summary` restituisce solo i campi richiesti, elencati in `coverage`, con istante UTC `as_of`. I problemi sono le diagnosi presenti in scheda, prive di stato separato. Si includono le sole terapie attive, gli ultimi dieci risultati del catalogo LOINC di laboratorio attivo, le ultime dieci visite per data e contesto e il flag ADI. `document_counts` distingue documenti datati ed esclusi. `documents` filtra per data del documento inclusa tra gli estremi (`period_applied: true`). Riporta id, sha256, date, kind, revision ed eventuale taint booleano. `excluded` conta gli allegati senza record Dossier datato e conservazione corrente. Nessun testo o nome di file.
5. **Esiti.** `outcome` verifica la cassetta dell’utente e della generazione corrente e confronta il codice fiscale dell’àncora decifrata con la scheda, oltre all’eventuale id. Le cassette senza questo riscontro restano indisponibili. `state` distingue pending, partial, applied, decided e discarded. Lo scarto della visita richiede la ricevuta esplicita. Se le ultime 200 righe locali per tipo non distinguono decided da discarded, si risponde unavailable. Ogni voce in `items` riporta item_id, kind, decision (pending, applied o discarded), corrected, commitment_ref da impegno_rif o commitment_ref esplicito e decided_at. Riferimento e data mancanti valgono null. Solo voci applicate con riferimento univoco propongono la chiusura di un’attesa. Nessuna attesa viene modificata.

## Visite per periodo

`capabilities` elenca `visits`. La richiesta usa `subject_ref`, `dal` e `al`. I due giorni civili sono inclusi e il periodo può durare da 1 a 31 giorni. Date impossibili, invertite o oltre il limite danno `invalid_request`. L’operatore converte la data della visita nel giorno di `Europe/Rome` prima del confronto, anche al cambio dell’ora.

La risposta contiene `schema`, `site_id`, `archive_generation`, `subject_ref`, `identifier_type`, `certainty`, `source_revision`, `as_of` (istante UTC della lettura), `coverage: ["visits"]`, `period_applied: true` e `visits`. L’elenco comprende tutte le voci `visit` della scheda nel periodo, escluse quelle cancellate, in ordine di giorno crescente. Può essere vuoto. Più voci nello stesso giorno restano distinte, anche se appartengono allo stesso accesso. Il limite di dieci del riepilogo vale solo per `recent_visits`.

Ogni voce espone esclusivamente tre campi.

- `day` è il giorno civile della visita in formato `YYYY-MM-DD`.
- `setting` conserva il luogo registrato (`home`, `ambulatory`, `hospital`) o `null` se manca. Un luogo assente da solo non dimostra un accesso a domicilio.
- `origin` vale `document` per una voce Dossier (`dossier` o `dossierAcquisition`) o una valutazione per atti, `agent` per un deposito con `provenance.visitId` valido e `clinician` per la registrazione diretta con luogo o modalità domiciliare. L’autore e il testo non determinano l’origine.

La lettura rifiuta l’intero risultato se una visita nel periodo è bloccata (`locked`), in bozza, priva di elementi per attribuirla o con metadati non interpretabili (`unavailable`). Nessun identificativo di voce, orario di visita, testo, autore o allegato esce dal comando.

## Richieste JSON

Ogni riga è un esempio indipendente. Sostituire i riferimenti con quelli della lettura corrente.

```jsonl
{"schema":"mediflow-operatore-raccordo/1","op":"capabilities"}
{"schema":"mediflow-operatore-raccordo/1","op":"resolve","identity":{"nome":"Alfa","cognome":"Esempio","nascita":"1980-01-01","identifier_type":"none"}}
{"schema":"mediflow-operatore-raccordo/1","op":"summary","subject_ref":"sr_…","fields":["allergies","active_problems","active_medications","recent_labs","recent_visits","care_flags","document_counts"]}
{"schema":"mediflow-operatore-raccordo/1","op":"documents","subject_ref":"sr_…","dal":"2026-01-01","al":"2026-01-31"}
{"schema":"mediflow-operatore-raccordo/1","op":"visits","subject_ref":"sr_…","dal":"2028-03-26","al":"2028-03-27"}
{"schema":"mediflow-operatore-raccordo/1","op":"outcome","subject_ref":"sr_…","visit_id":"00000000-0000-4000-8000-000000000001"}
```
