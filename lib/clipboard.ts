'use client';

export function warnBrowserFailure(message: string, cause: unknown) {
    console.warn(message, cause instanceof DOMException ? cause.code : 'error');
}

function canCopy(signal?: AbortSignal) {
    return !signal?.aborted && typeof document !== 'undefined'
        && (typeof document.hasFocus !== 'function' || document.hasFocus());
}

export async function copyToClipboard(text: string, signal?: AbortSignal): Promise<boolean> {
    if (!canCopy(signal)) return false;
    try {
        if (typeof globalThis.navigator?.clipboard?.writeText === 'function') {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch (error) {
        warnBrowserFailure('SISS clipboard write unavailable', error);
        if (!canCopy(signal)) return false;
    }

    try {
        const field = document.createElement('textarea');
        field.setAttribute('readonly', '');
        Object.assign(field.style, { position: 'fixed', left: '-999999px', top: '0' });
        document.body.appendChild(field);
        try {
            field.value = text;
            field.focus();
            field.select();
            return !signal?.aborted && document.execCommand('copy');
        } finally {
            field.value = '';
            field.remove();
        }
    } catch (error) {
        warnBrowserFailure('SISS fallback copy unavailable', error);
        return false;
    }
}
