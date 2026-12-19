import type { DossierAcquisitionItem, DossierAcquisitionSource } from '@/lib/dossier-acquisition-receipt';
import type { DocumentPassages } from './document-viewer-passages';

export const ACQUISITION_STATUS = {
    acquired: 'Acquisita',
    review: 'Da verificare',
    already_present: 'Già in scheda all’importazione',
    excluded: 'Esclusa',
    withdrawn: 'Ritirata',
    withdrawal_blocked: 'Ritiro bloccato',
} satisfies Record<DossierAcquisitionItem['status'], string>;

const REASON = {
    admitted_document: undefined,
    origin_uncertain: 'Provenienza del documento da verificare.',
    excluded_origin: 'Bozza interna riconosciuta.',
    multiple_subjects: 'Il documento contiene più assistiti.',
    identity_unverified: 'Identità o ruolo dell’assistito da verificare.',
    identity_duplicate: 'Il codice dell’assistito identifica più schede.',
    identity_mismatch: 'L’assistito nel documento non coincide con questa scheda.',
    profile_unqualified: 'Famiglia documentale senza un profilo di lettura verificato.',
    not_definitive: 'Lo stato definitivo del documento non è verificabile.',
    document_revision: 'Il documento sostituisce o integra un documento precedente. Controlla le voci già in scheda.',
    superseded_version: 'Nell’import c’è una versione più recente di questo documento.',
    map_unavailable: 'Il testo e la sua posizione nell’originale non sono verificabili.',
    passage_missing: 'Il passo che sostiene il dato non è localizzato nell’originale.',
    table_text_unresolved: 'Accanto alla riga c’è testo che potrebbe farne parte.',
    date_unverified: 'Data della voce non verificata nel documento.',
    no_readable_rows: 'Nessuna riga di prescrizione leggibile.',
    source_values_conflict: 'Nel documento i valori o i ruoli non concordano.',
    missing_subject: 'Manca l’identificativo dell’assistito.',
    missing_nre: 'Manca il numero della ricetta (NRE).',
    missing_date: 'Manca la data di prescrizione.',
    missing_kind: 'Manca il tipo di prescrizione.',
    missing_description: 'Manca la descrizione della riga.',
    missing_quantity: 'Manca la quantità prescritta.',
    missing_code: 'Manca il codice della riga.',
    model_only: 'Proposta da modello, da verificare sull’originale.',
    conflicting_record: 'Il dato nella scheda è diverso da quello del documento.',
    comparison_unreadable: 'Il dato già in scheda non è leggibile per il confronto.',
    comparison_changed: 'La scheda è cambiata durante il confronto.',
    source_changed: 'L’originale non coincide con l’impronta registrata.',
    session_changed: 'La sessione è cambiata durante l’acquisizione. Rileggi il Dossier.',
    same_record: undefined,
    record_created: undefined,
    record_withdrawn: undefined,
    record_modified: 'La voce è stata modificata dopo l’acquisizione. Controlla le rettifiche nel diario.',
    record_has_derivatives: 'Altri dati della scheda sono collegati a questa voce.',
    write_failed: 'Scrittura da verificare. Rileggi il Dossier prima di riprovare.',
} satisfies Record<DossierAcquisitionItem['reason'], string | undefined>;

const FIELDS = {
    title: 'Titolo', text: 'Testo', date: 'Data', subject: 'Assistito', nre: 'Numero ricetta',
    kind: 'Tipo di prescrizione', description: 'Descrizione', quantity: 'Quantità', code: 'Codice',
    prescriber: 'Prescrittore', total: 'Numero totale di voci',
};
const CDA_DATE: Record<NonNullable<DossierAcquisitionSource['dateRole']>, string> = {
    document_creation: 'Data di creazione',
    document_date: 'Data del documento',
    visit: 'Data della visita',
    exam: 'Data dell’esame',
    discharge: 'Data di dimissione',
};

export function acquisitionReason(item: Pick<DossierAcquisitionItem, 'reason' | 'status'>): string | undefined {
    return REASON[item.reason] ?? (item.status === 'review' ? 'Verifica questa voce sull’originale.' : undefined);
}

export function acquisitionEvidence(item?: Pick<DossierAcquisitionItem, 'reason' | 'status' | 'source'>, available?: Omit<DocumentPassages, 'fields'>): DocumentPassages {
    const source = item?.source;
    const passages = item?.source?.passages.length ? item.source.passages : available?.passages ?? [];
    const issue = item?.status === 'review' ? available?.issue ?? acquisitionReason(item)
        : item?.source && !passages.length ? 'Passi non localizzati nell’originale.' : undefined;
    const date = source?.dateRole ? CDA_DATE[source.dateRole] : source?.profile === 'prescription-reminder-v1' ? 'Data di prescrizione' : FIELDS.date;
    return { passages, fields: { ...FIELDS, date }, issue, initialPage: available?.initialPage };
}
