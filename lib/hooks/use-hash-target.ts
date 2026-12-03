'use client';

import { useSyncExternalStore } from 'react';

function subscribeHash(onChange: () => void) {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
}

export function useHashTarget(id: string): boolean {
    return useSyncExternalStore(subscribeHash, () => window.location.hash === `#${id}`, () => false);
}
