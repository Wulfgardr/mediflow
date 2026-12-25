# ADR 0055: write paired per checkup versionati

Status: Accepted

## Contesto

ADR 0052, ADR 0053 e ADR 0054 hanno aperto il write paired su profilo
paziente, diario clinico e terapie. I checkup/appuntamenti sono il passo
successivo per rendere utile il client paired senza introdurre ancora sync
record-level o merge automatico. La tabella `checkups` non esponeva ancora una
concorrenza row-level ne una semantica di soft delete remota.

## Opzioni

1. Pubblicare solo read remoto dei checkup.
   - Pro: diff piccolo.
   - Contro: non abilita il lavoro reale da iPad/iPhone.

2. Pubblicare read/create/update/soft-delete con `checkups.version`.
   - Pro: boundary paired utile, `409` PHI-safe, audit esplicito e nessun hard delete remoto.
   - Contro: richiede migrazione DB, OpenAPI `1.10.0` e smoke dedicato.

3. Aspettare sync/offline completo.
   - Pro: modello finale piu uniforme.
   - Contro: blocca il thin slice e mescola write boundary con replica.

## Decisione

Adottiamo l'opzione 2.

La slice espone:

- `GET /api/v1/network/patients/{id}/checkups`
- `POST /api/v1/network/patients/{id}/checkups`
- `GET /api/v1/network/patients/{id}/checkups/{checkupId}`
- `PUT /api/v1/network/patients/{id}/checkups/{checkupId}`
- capability `network.replica.readonly-checkups`
- capability `network.replica.write-checkups`
- `checkups.version` obbligatoria per update paired e conflitto `409 VERSION_CONFLICT`
- soft delete/restore via `deletedAt` e `deletionReason`
- audit PHI-safe con attore operatore, paired-client flag e scope ambulatoriale

Restano fuori:

- hard delete remoto paired
- campi AI/document-derived e provenance documentale
- sync record-level, coda offline e merge automatico
- osservazioni, cataloghi e riconciliazione completa

## First Thin Slice

1. Aggiungere `checkups.version`, `updated_at`, `deleted_at` e
   `deletion_reason` con fallback runtime.
2. Pubblicare helper read/write network scoped su ambulatorio effettivo.
3. Aggiornare OpenAPI a `1.10.0` e capability discovery.
4. Aggiungere smoke `test:network:home-base-checkup-write`.
5. Tenere il workstream aperto per osservazioni, cataloghi e sync.

## Riferimenti

- [ADR 0038](https://github.com/Wulfgardr/mediflow/blob/cd20934e20afaf37c283a18966ac5ea72b8d1a31/docs/adr/0038-network-readonly-data-plane-auth-boundary.md)
- [ADR 0048](./0048-apple-shared-client-architecture-and-home-base-runtime.md)
- [ADR 0052](./0052-network-patient-profile-write-boundary.md)
- [ADR 0053](./0053-network-diary-entry-write-boundary.md)
- [ADR 0054](./0054-network-therapy-write-boundary.md)
- [OpenAPI v1](../openapi/mediflow-v1.yaml)


## Estensione atomica del 26 settembre 2026

Per create/update paired, il controllo di scope, identita, padre attivo e
versione corrente converge con la mutazione e l'audit richiesto nello stesso
owner checkup sincrono IMMEDIATE descritto in ADR 0015. Nessun evento best-effort
dopo il commit sostituisce l'audit transazionale. Una mutazione deve interessare
esattamente una riga; IGNORE sul dominio o sull'audit annulla l'operazione.
Paziente mancante o cancellato produce 404; paziente soltanto archiviato resta
ammesso. Il restore del checkup non ripristina implicitamente il paziente.

Capability, autenticazione, scope ambulatoriale, gate ENC/provenienza, payload
e normalizzazione paired restano invariati. Il limite JSON di ADR 0124 rimane
quello esistente: questa estensione non trasferisce ai checkup le nuove
restrizioni di input introdotte per altre famiglie. Nessun hard delete, sync,
writer documentale o accesso direct-native entra nel perimetro.

## Estensione del 25 dicembre 2026: ripetizione sicura e visita con richiamo

La creazione paired di un checkup con id esplicito si può ripetere dopo una
risposta persa. Se paziente, titolo, data, note, stato e origine coincidono con
la riga presente e non eliminata, la risposta è 200 con `idempotent: true`, senza
altra scrittura né audit. In ogni altro caso resta 409. Il confronto usa la riga
corrente, come per il diario: se il contenuto attuale è diverso o il controllo è
eliminato, la risposta è 409 e il client rilegge lo stato. Un contenuto cambiato e
poi riportato uguale dà 200 con la versione corrente. Le note cifrate vanno rispedite uguali.

La creazione di una voce di diario accetta il campo facoltativo `followUp`, un
checkup con id proprio. Voce e checkup si scrivono nella stessa transazione
IMMEDIATE, con entrambe le capability di scrittura, oppure nessuno dei due.
L'evento `entry.created` porta l'impronta dell'id del checkup. La ripetizione è
confermata solo con lo stesso checkup della prima registrazione: ometterlo,
cambiarlo o abbinarne uno registrato a parte, anche se identico, dà 409. Senza
quell'evento, per esempio dopo un ripristino, l'abbinamento non è provato: con
`followUp` la risposta è 409, senza conferma la sola voce e non cita il checkup.

I campi sconosciuti di create e update checkup danno 400: prima venivano ignorati
con esito positivo. Gli host 0.9.x precedenti a questa estensione rifiutano
`followUp` con 400 e non scrivono. La 0.8.6 invece ignora il campo: registra la
voce, perde il checkup e risponde 201 senza `followUp`. Il client considera
registrato il checkup solo se la risposta contiene `followUp`. Dopo
l'aggiornamento di quell'host la ripetizione dà 409, perché la voce esiste senza
checkup.
La creazione dal Web conserva il 409 sull'id già presente.
