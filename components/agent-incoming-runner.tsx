'use client';

import { useAgentIncoming } from '@/lib/hooks/effects/use-agent-incoming';

export function AgentIncomingRunner() {
    useAgentIncoming();
    return null;
}
