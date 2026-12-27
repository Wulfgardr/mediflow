'use client';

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
    } catch {
        console.warn('SISS clipboard write unavailable');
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
    } catch {
        console.warn('SISS fallback copy unavailable');
        return false;
    }
}
