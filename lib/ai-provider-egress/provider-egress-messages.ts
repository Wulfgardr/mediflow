import type { ProviderEgressResultView, ProviderEgressStatus } from './provider-egress-browser';
import type { ProviderEgressDenial } from './provider-egress-denials';

const NEW_PREVIEW = 'Prepara una nuova anteprima.';
export const DENIAL_LABELS: Readonly<Record<ProviderEgressDenial, string>> = {
    preparation_invalid: `Il testo preparato non è più valido. ${NEW_PREVIEW}`,
    settings_unavailable: 'Le impostazioni non sono leggibili. Ricarica la pagina.',
    function_disabled: 'La funzione è spenta per questo provider. Accendila e prepara una nuova anteprima.',
    controller_declaration_missing: 'Per i documenti dei pazienti manca la dichiarazione del titolare.',
    model_unqualified: 'Il modello non è ammesso per questo documento.',
    credential_missing: 'Su questo Mac manca la chiave API del provider. Aggiungila e prepara una nuova anteprima.',
    configuration_incomplete: 'Su questo Mac la configurazione del provider è incompleta. Completala e prepara una nuova anteprima.',
    redaction_evidence_denied: 'La pseudonimizzazione locale non ha un’evidenza valida.',
    redaction_evidence_changed: `La pseudonimizzazione locale è cambiata dopo l’anteprima. ${NEW_PREVIEW}`,
    consent_missing: `La conferma non è valida. ${NEW_PREVIEW}`,
    consent_expired: `Il tempo per confermare è scaduto. ${NEW_PREVIEW}`,
    consent_mismatch: `Il testo non corrisponde all’anteprima confermata. ${NEW_PREVIEW}`,
    consent_used: `Questa anteprima è già stata usata. ${NEW_PREVIEW}`,
    payload_changed: `Il testo è cambiato dopo la conferma. ${NEW_PREVIEW}`,
    settings_changed: 'Le impostazioni sono cambiate dopo la conferma. Controllale e prepara una nuova anteprima.',
    audit_unavailable: 'Il registro delle uscite non è scrivibile.',
};
export const ORIGIN_NOTICES: Readonly<Record<ProviderEgressStatus['origin'], string | null>> = {
    default: null,
    authentic: null,
    unattested: 'Le impostazioni salvate non risultano registrate da questa pagina: valgono come spente e senza dichiarazione.',
    restored: 'Le impostazioni arrivano da un altro archivio o da un ripristino: valgono come spente e senza dichiarazione.',
};

function isDenial(code: string | undefined): code is ProviderEgressDenial {
    return code !== undefined && Object.hasOwn(DENIAL_LABELS, code);
}
export function resultMessage(result: ProviderEgressResultView): string | null {
    if (result.outcome === 'denied') return `Nulla è stato inviato. ${isDenial(result.code) ? DENIAL_LABELS[result.code] : 'Invio non consentito.'}`;
    if (result.outcome === 'provider_failed') return result.sent ? 'Il provider non ha dato una risposta valida.'
        : 'Nulla è stato inviato: la richiesta si è fermata prima di partire.';
    if (result.outcome === 'response_discarded' || result.outcome === 'response_invalid') return 'Risposta scartata.';
    return null;
}
