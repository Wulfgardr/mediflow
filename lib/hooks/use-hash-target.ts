'use client';

import { useSyncExternalStore } from 'react';

export const HASH_REQUEST_EVENT = 'mediflow:hash-request';

function subscribeHash(onChange: () => void) {
    window.addEventListener('hashchange', onChange);
    return () => window.removeEventListener('hashchange', onChange);
}

export function useHashTarget(id: string): boolean {
    return useSyncExternalStore(subscribeHash, () => window.location.hash === `#${id}`, () => false);
}

export function requestHashTarget(hash: string): void {
    if (window.location.hash === hash) window.dispatchEvent(new CustomEvent(HASH_REQUEST_EVENT, { detail: hash }));
    else window.location.hash = hash;
}

function scrollToHashTarget(id: string): void {
    const behavior = window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'auto' : 'smooth';
    document.getElementById(id)?.scrollIntoView({ behavior, block: 'start' });
}

export function subscribeHashArrival(id: string, onArrive: () => void): () => void {
    const hash = `#${id}`;
    const arrive = () => {
        onArrive();
        scrollToHashTarget(id);
    };
    const onHashChange = () => { if (window.location.hash === hash) arrive(); };
    const onRequest = (event: Event) => { if (event instanceof CustomEvent && event.detail === hash) arrive(); };
    window.addEventListener('hashchange', onHashChange);
    window.addEventListener(HASH_REQUEST_EVENT, onRequest);
    onHashChange();
    return () => {
        window.removeEventListener('hashchange', onHashChange);
        window.removeEventListener(HASH_REQUEST_EVENT, onRequest);
    };
}
