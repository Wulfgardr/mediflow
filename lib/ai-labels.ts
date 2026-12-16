/**
 * Glossario unico italiano per le etichette dello stack intelligente.
 *
 * Prima di questo modulo le superfici AI mostravano valori inglesi crudi
 * (high/medium, green/red, catalog/none) in modo incoerente tra loro. Centralizza
 * la traduzione cosi la scheda parla una sola lingua. Le funzioni sono tolleranti:
 * su valore sconosciuto restituiscono l'input pulito invece di rompere la UI.
 */


function fallbackLabel(value: string | undefined | null): string {
    return (value ?? '').toString().trim();
}

/** Livello di qualita di un documento analizzato: green | yellow | red. */
export function qualityLabel(value: string | undefined | null): string {
    switch (fallbackLabel(value).toLowerCase()) {
        case 'green': return 'Buona';
        case 'yellow': return 'Da verificare';
        case 'red': return 'Critica';
        default: return fallbackLabel(value);
    }
}
const DOCUMENT_CLASS_LABELS: Record<string, string> = {
    identity_document: 'Documento di identita',
    medication_prescription: 'Prescrizione farmaco',
    specialist_service_prescription: 'Impegnativa specialistica',
    lab_prescription: 'Impegnativa laboratorio',
    imaging_prescription: 'Impegnativa imaging',
    screening_prescription_or_invitation: 'Screening/invito',
    specialist_report: 'Referto specialistico',
    visit_transcript: 'Trascrizione della visita',
    lab_report: 'Referto di laboratorio',
    imaging_report: 'Referto imaging',
    exemption_document: 'Esenzione',
    prosthetic_prescription: 'Prescrizione protesica',
    administrative: 'Amministrativo',
    mute_or_scanned: 'Scansione/muto',
    unknown: 'Da classificare',
};

export function documentClassLabel(value: string | undefined | null): string {
    const key = fallbackLabel(value).toLowerCase();
    return DOCUMENT_CLASS_LABELS[key] ?? fallbackLabel(value);
}

const services = {
    ollama: { name: 'Ollama · sul Mac', data: 'Nessun dato inviato all’esterno. MediFlow ha usato solo il modello indicato.' },
    chatgpt_subscription: { name: 'OpenAI · abbonamento ChatGPT', data: 'Dati oscurati e inviati a OpenAI con il tuo consenso. Si applicano le condizioni di conservazione di ChatGPT. MediFlow ha usato solo il modello indicato.' },
} as const;
const steps = {
    context_minimization: 'Riduzione del contesto', layer1_redaction: 'Primo passaggio di oscuramento',
    layer2_redaction: 'Secondo passaggio di oscuramento', envelope_validation: 'Verifica del formato',
} as const;
export const proposalModel = (receipt: { provider: keyof typeof services; model: string }) => `${services[receipt.provider].name} · ${receipt.model}`;
export const proposalData = (provider: keyof typeof services) => services[provider].data;
export const proposalSteps = (labels: readonly (keyof typeof steps)[]) => labels.map(step => steps[step]).join(' → ');
