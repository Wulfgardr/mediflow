export function readEncryptedList<T = unknown>(value: unknown): T[] | null {
    if (value === undefined || value === null) return [];
    return Array.isArray(value) ? value as T[] : null;
}

export const UNREADABLE_LIST = {
    diagnoses: 'Le diagnosi di questa scheda non sono leggibili con la chiave di questa sessione: nessuna modifica.',
    allergies: 'Allergie non leggibili. Nessuna modifica.',
    exemptions: 'Le esenzioni di questa scheda non sono leggibili con la chiave di questa sessione: nessuna modifica.',
} as const;

export const UNREADABLE_LIST_SUMMARY = Object.freeze({
    diagnoses: 'Diagnosi non leggibili con la chiave di questa sessione.',
    documentInsights: 'Sintesi documentali non leggibili con la chiave di questa sessione.',
});
