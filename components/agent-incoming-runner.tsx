'use client';

import { usePathname } from 'next/navigation';
import { useAgentIncoming } from '@/lib/hooks/effects/use-agent-incoming';

export function AgentIncomingRunner() {
    useAgentIncoming(usePathname());
    return null;
}
