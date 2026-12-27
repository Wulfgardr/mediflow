/**
 * SISS Integration Utilities
 * Sistema Informativo Socio Sanitario - Regione Lombardia
 *
 * This module provides utility functions for controlled browser handoff to the
 * official regional web applications currently reachable from MediFlow. It does
 * not implement a certified SISS backend integration.
 */
import { SISS_ACTION_URLS } from './siss-urls';
import { copyToClipboard } from './clipboard';

export interface OpenSissResult {
    success: boolean;
    opened: boolean;
    message: string;
}

export type SissPortalWindow = Window | null;

export interface SissPortalHandoffInput {
    handoffUrl: string;
    clipboardText?: string | null;
    popupWindow?: SissPortalWindow;
    signal?: AbortSignal;
}

function closeBlankWindow(popup?: SissPortalWindow) {
    try { popup?.close(); } catch { console.warn('SISS popup unavailable'); }
}

export function prepareSissPortalWindow(): SissPortalWindow {
    const popup = window.open('', '_blank');
    if (!popup) return null;
    try {
        popup.opener = null;
    } catch {
        closeBlankWindow(popup);
        return null;
    }
    try {
        popup.blur();
        window.focus();
    } catch {
        console.warn('SISS focus unavailable');
    }
    return popup;
}

const SISS_HANDOFF_URLS: ReadonlySet<string> = new Set(Object.values(SISS_ACTION_URLS).map((url) => new URL(url).href));

export function isAllowedSissHandoffUrl(handoffUrl: string): boolean {
    try {
        const url = new URL(handoffUrl.trim());
        return url.protocol === 'https:' && !url.username && !url.password && SISS_HANDOFF_URLS.has(url.href);
    } catch {
        return false;
    }
}

const notOpened = (message: string): OpenSissResult => ({ success: false, opened: false, message });

export async function completeSissPortalHandoff(input: SissPortalHandoffInput): Promise<OpenSissResult> {
    if (!isAllowedSissHandoffUrl(input.handoffUrl)) {
        closeBlankWindow(input.popupWindow);
        return notOpened('Portale SISS non disponibile per questa operazione.');
    }
    const popup = input.popupWindow ?? prepareSissPortalWindow();
    if (!popup) return notOpened('Il browser ha bloccato l\'apertura del portale SISS. Consenti i popup e riprova.');

    const text = input.clipboardText?.trim().toUpperCase();
    const copied = !text || await copyToClipboard(text, input.signal);
    if (input.signal?.aborted) return notOpened('Richiesta annullata.');
    try {
        popup.location.href = input.handoffUrl;
        popup.focus();
    } catch {
        return notOpened('Non sono riuscito ad aprire il portale SISS. Chiudi eventuali tab vuote e riprova.');
    }
    const message = !copied ? 'Portale SISS aperto, ma copia negli appunti non riuscita. Copia il codice fiscale dall’intestazione della scheda.'
        : text ? 'Codice fiscale copiato negli appunti: incolla con ⌘V nel portale regionale.' : 'Portale SISS aperto.';
    return { success: copied, opened: true, message };
}
