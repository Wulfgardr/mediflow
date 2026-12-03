export const clinicalInkMs = 220;
export const recordUndoMs = 6500;
export const navigationBlurGraceMs = 140;
const navigationIntentMs = 90;

export function acknowledgeClinicalWrite() {
    if (document.visibilityState === 'visible' && !window.matchMedia('(prefers-reduced-motion: reduce)').matches) {
        navigator.vibrate?.(10);
    }
}

export function navigationIntent(prefetch: () => void) {
    const sources = new Set<'pointer' | 'focus'>();
    let timer: ReturnType<typeof setTimeout> | undefined;
    function cancel() {
        clearTimeout(timer);
        sources.clear();
    }
    return {
        enter(source: 'pointer' | 'focus') {
            if (!sources.size) timer = setTimeout(prefetch, navigationIntentMs);
            sources.add(source);
        },
        leave(source: 'pointer' | 'focus') {
            sources.delete(source);
            if (!sources.size) cancel();
        },
        cancel,
    };
}
