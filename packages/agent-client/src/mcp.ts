import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { workflowText, type WorkflowStep } from '../../mcp/src/workflow.ts';

const outcomes = new Map<string, WorkflowStep>([
    ['pending', 'pending'], ['registered', 'registered'], ['approved', 'approved'],
    ['CF da confermare', 'identity_pending'], ['CF stabilito', 'sources'],
    ['correzione_salvata', 'corrected'], ['verificato', 'verified'],
    ['closed', 'deposited'], ['depositata, copie locali rimosse', 'deposited'], ['open', 'interrupted'], ['waiting', 'waiting'],
    ['applied', 'applied'], ['not_applied', 'not_applied'], ['unavailable', 'unavailable'],
]);

export function visitReply(result: Record<string, unknown>) {
    const status = result.stato ?? result.status ?? (result.mandateRef ? 'approved' : null);
    const state = typeof status === 'string' && outcomes.get(status);
    if (!state) throw new Error('AGENT_STATE_INVALID');
    return { ...workflowText('visit_agent', state, JSON.stringify(result)), structuredContent: result };
}

export function visitFailure(failure: { error: string; visitId?: string | undefined; status?: number }) {
    const state = failure.error === 'CF_DA_CONFERMARE' ? 'identity_pending' : failure.visitId ? 'interrupted' : 'denied';
    return { isError: true as const, ...workflowText('visit_agent', state, JSON.stringify(failure)) };
}

export function registerAgentMandateTool(server: McpServer, retrieve: (agentRef: string, signal: AbortSignal) => Promise<CallToolResult>) {
    server.registerTool('mediflow_ritira_mandato', {
        title: 'Ritira il mandato', description: 'Recupera le autorizzazioni concesse all’app già collegata all’ultimo sblocco.',
        inputSchema: z.object({ agentRef: z.string().uuid() }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, ({ agentRef }, context) => retrieve(agentRef, context.mcpReq.signal));
}
