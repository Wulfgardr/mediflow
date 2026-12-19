'use client';

import { useEffect } from 'react';
import { refreshAgentIncoming, startAgentIncoming } from '../../agent-incoming';

export function useAgentIncoming(pathname: string) {
    useEffect(startAgentIncoming, []);
    const reviewing = pathname.startsWith('/da-decidere');
    useEffect(() => { void refreshAgentIncoming(); }, [reviewing]);
}
