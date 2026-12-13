import type { KeyboardEvent } from 'react';

export function autocompleteKeyboard<T>(results: readonly T[], open: boolean, active: number,
    setOpen: (open: boolean) => void, highlight: (index: number) => void, select: (result: T) => void, cancel: () => void) {
    return (event: KeyboardEvent<HTMLInputElement>) => {
        if (event.nativeEvent.isComposing) return;
        if (event.key === 'Escape' || event.key === 'Tab') {
            if (open && event.key === 'Escape') event.preventDefault();
            cancel();
            setOpen(false);
            highlight(-1);
        } else if (event.key === 'Enter') {
            const item = results[active];
            if (open && item !== undefined) {
                event.preventDefault();
                select(item);
            }
        } else if (results.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
            event.preventDefault();
            setOpen(true);
            const down = event.key === 'ArrowDown';
            const index = active < 0 && !down ? results.length - 1 : (active + (down ? 1 : -1) + results.length) % results.length;
            highlight(index);
        }
    };
}
