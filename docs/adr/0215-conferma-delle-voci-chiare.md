# ADR 0215. Conferma delle voci chiare nella visita

Data: 2026-12-22

Stato: **Proposta**

## Problema

Un dubbio sullo stato di una terapia impedisce al medico di registrare insieme la nota, i PDF e le altre voci già verificate.

## Decisione proposta

Si emenda il punto 2 dell’[ADR 0202](0202-da-decidere-e-decisione-voce-per-voce.md). Nella singola visita Web il medico può confermare insieme le voci chiare. La conferma nativa e il comando per tutte le visite pronte restano integrali. Il deposito da solo non modifica la scheda.

Ogni gruppo ripartisce tutte le voci pendenti fra applicate, scartate e rinviate. La transazione verifica la partizione e lega la ricevuta all’identificativo del gruppo e all’impronta del comando. Ripetere lo stesso comando restituisce la ricevuta. Se il contenuto cambia, la scrittura viene rifiutata. Solo le voci scelte contribuiscono alle liste cifrate. Il primo gruppo può creare la scheda e i successivi restano vincolati allo stesso paziente.

La visita resta in coda fino all’ultima decisione. Le voci rinviate restano nella cassetta e si riesaminano sulla scheda aggiornata. Lo scarto lascia una traccia di audit. Le regole di ripristino e di esclusione dei dati dei pazienti rimossi restano in vigore.

Il codice suggerito resta distinto da quello scritto nel documento. Per presentarlo come chiaro occorrono identità univoca, soggetto paziente, citazione verificata senza dubbi e corrispondenza con il catalogo OMS della stessa versione. Una scelta ambigua resta al medico, che può registrare la sola descrizione.

Per la terapia in corso si conservano la fonte e il giorno del racconto. L’inizio resta vuoto se ignoto. Una prescrizione o un consiglio non attestano l’assunzione. Se la terapia è già in scheda e la nota non aggiunge nulla, la voce si chiude senza scrivere. Una dose diversa, una ripresa o una sospensione restano fuori dal gruppo: il medico conferma la singola voce, che aggiorna solo una terapia compatibile, verificata di nuovo per identificativo e versione al momento della scrittura. La sospensione non cambia la dose e l’aggiornamento non cambia la data di inizio. Se le terapie compatibili sono più di una, o se la dose riferita contraddice quella scritta nel nome del farmaco, la modifica si fa in scheda. Il medico può scegliere «Da verificare» quando conosce il farmaco ma non lo stato.

## Conseguenze

La revisione può richiedere più gesti separati nel tempo. Le ricevute già registrate restano valide dopo i gruppi successivi. Si usa lo schema SQLite 20.
