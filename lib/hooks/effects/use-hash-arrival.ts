'use client';

import { useEffect, useEffectEvent } from 'react';
import { subscribeHashArrival } from '@/lib/hooks/use-hash-target';

export function useHashArrival(id: string, { ready = true, onArrive = () => {} }: { ready?: boolean; onArrive?: () => void } = {}): void {
    const arrive = useEffectEvent(onArrive);
    useEffect(() => ready ? subscribeHashArrival(id, arrive) : undefined, [id, ready]);
}
