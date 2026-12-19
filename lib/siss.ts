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

// --- Open SISS Prescrizione ---
export interface OpenSissResult {
    success: boolean;
    opened: boolean;
    message: string;
}

export type SissPortalWindow = Window | null;

export interface SissPortalHandoffInput {
    handoffUrl: string;
    clipboardText?: string;
    successMessage?: string;
    popupWindow?: SissPortalWindow;
}

function tryOpenSissPortalWindow(): SissPortalWindow {
    const popupWindow = window.open('', '_blank');
    if (!popupWindow) {
        return null;
    }

    try {
        popupWindow.opener = null;
    } catch (error) {
        console.error('Failed to detach SISS popup opener:', error);
    }

    try {
        popupWindow.blur();
        window.focus();
    } catch {
        // Best-effort: some browsers ignore focus restoration after opening a tab.
    }

    return popupWindow;
}

function navigateSissPortalWindow(popupWindow: Window, handoffUrl: string): boolean {
    try {
        popupWindow.location.href = handoffUrl;
        popupWindow.focus();
        return true;
    } catch (error) {
        console.error('Failed to navigate SISS popup:', error);
        return false;
    }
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

export function prepareSissPortalWindow(): SissPortalWindow {
    return tryOpenSissPortalWindow();
}

export async function completeSissPortalHandoff(input: SissPortalHandoffInput): Promise<OpenSissResult> {
    if (!isAllowedSissHandoffUrl(input.handoffUrl)) {
        try { input.popupWindow?.close(); } catch { /* the blank popup may already be gone */ }
        return {
            success: false,
            opened: false,
            message: 'Portale SISS non disponibile per questa operazione.',
        };
    }

    const popupWindow = input.popupWindow ?? tryOpenSissPortalWindow();
    if (!popupWindow) {
        return {
            success: false,
            opened: false,
            message: 'Il browser ha bloccato l\'apertura del portale SISS. Consenti i popup e riprova.',
        };
    }

    const normalizedText = (input.clipboardText ?? '').trim().toUpperCase();
    if (!normalizedText) {
        const opened = navigateSissPortalWindow(popupWindow, input.handoffUrl);
        if (!opened) {
            return {
                success: false,
                opened: false,
                message: 'Non sono riuscito ad aprire il portale SISS. Chiudi eventuali tab vuote e riprova.',
            };
        }

        return {
            success: true,
            opened,
            message: input.successMessage ?? 'Portale SISS aperto.',
        };
    }

    const copied = await copyToClipboard(normalizedText);
    const opened = navigateSissPortalWindow(popupWindow, input.handoffUrl);
    if (!opened) {
        return {
            success: false,
            opened: false,
            message: 'Non sono riuscito ad aprire il portale SISS. Chiudi eventuali tab vuote e riprova.',
        };
    }

    if (!copied) {
        return {
            success: false,
            opened,
            message: 'Portale SISS aperto, ma copia negli appunti non riuscita. Copia il codice fiscale dall’intestazione della scheda.',
        };
    }

    return {
        success: true,
        opened,
        message: input.successMessage ?? 'Codice fiscale copiato negli appunti: incolla con ⌘V nel portale regionale.',
    };
}
