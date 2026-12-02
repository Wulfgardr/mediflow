'use client';

import { useCallback, useState } from 'react';
import { confirmationPinError, isStoredConfirmationPin, LEGACY_PIN_HEADER, numericPinError,
    validateConfirmationPinSubmission, validateNumericPinSubmission } from '@/lib/security/pin-input';

export function useConfirmationPin(format: 'text' | 'numeric' = 'text') {
    const [draft, setDraft] = useState({ value: '', confirmed: false });
    const setPin = useCallback((value: string) => setDraft({ value, confirmed: false }), []);
    const { value, confirmed } = draft;
    const validate = format === 'numeric' ? validateNumericPinSubmission : validateConfirmationPinSubmission;
    const errorWhileTyping = format === 'numeric' ? numericPinError : confirmationPinError;
    const submissionError = confirmed ? null : validate(value);
    const needsConfirmation = submissionError !== null && isStoredConfirmationPin(value);
    const legacyControl = needsConfirmation ? <button type="button" className="mf-button-secondary"
        onClick={() => setDraft(current => current.value === value ? { value, confirmed: true } : current)}>
        È il PIN del mio archivio precedente
    </button> : null;
    const headers: Record<string, string> = confirmed ? { [LEGACY_PIN_HEADER]: 'confirmed' } : {};
    return {
        pin: value, setPin, valid: submissionError === null, submissionError, legacyControl,
        error: confirmed ? null : errorWhileTyping(value),
        headers,
    };
}
