'use client';

const isDocumentFocused = () => typeof document !== 'undefined'
    && (typeof document.hasFocus !== 'function' || document.hasFocus());

export async function copyToClipboard(text: string): Promise<boolean> {
    if (!isDocumentFocused()) return false;
    try {
        if (globalThis.navigator?.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        console.warn('SISS clipboard write unavailable');
        if (!isDocumentFocused()) return false;
    }

    try {
        const textArea = document.createElement('textarea');
        textArea.value = text;
        textArea.setAttribute('readonly', '');
        textArea.style.position = 'fixed';
        textArea.style.left = '-999999px';
        textArea.style.top = '0';
        document.body.appendChild(textArea);
        try {
            textArea.focus();
            textArea.select();
            return document.execCommand('copy');
        } finally {
            textArea.value = '';
            try {
                textArea.remove();
            } catch {
                console.warn('SISS clipboard cleanup unavailable');
            }
        }
    } catch {
        console.warn('SISS fallback copy unavailable');
        return false;
    }
}
