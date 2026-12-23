import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { workflowText, type WorkflowStep } from '../../mcp/src/workflow.ts';
import { VISIT_OPERATIONS } from '../../../lib/agent-mandate-contract.ts';
import { agentCommandFailure, executeAgentCommand, type AgentCommand } from './commands.ts';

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

export function createAgentVisitMcpServer(directory?: string) {
    const server = new McpServer({ name: 'mediflow-visit-agent', version: '1.0.0' }, {
        instructions: 'Prima collega l’agente e verifica il mandato. Dopo un’interruzione riprendi la stessa visita. Un deposito chiuso attende ancora la decisione del medico in MediFlow.',
    });
    const run = async (command: AgentCommand, signal: AbortSignal) => {
        try { return visitReply(await executeAgentCommand(command, directory, signal)); }
        catch (error) { return visitFailure(agentCommandFailure(error)); }
    };
    const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    server.registerTool('mediflow_collega', {
        title: 'Collega un agente', description: 'Chiede un codice da approvare nella pagina Agenti di MediFlow.',
        inputSchema: z.object({ origin: z.string(), name: z.string().min(1).max(80), operations: z.array(z.enum(VISIT_OPERATIONS)).optional() }).strict(), annotations,
    }, (args, context) => run({ command: 'collega', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_completa_collegamento', {
        title: 'Completa il collegamento', description: 'Conserva la credenziale privata dopo l’approvazione del codice nella pagina Agenti.',
        inputSchema: z.object({ requestId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'completa', ...args }, context.mcpReq.signal));
    registerAgentMandateTool(server, (agentRef, signal) => run({ command: 'ritira', agentRef }, signal));
    server.registerTool('mediflow_deposita_visita', {
        title: 'Deposita la visita', description: 'Invia i dati preparati, i PDF e la trascrizione a «Da decidere». La scheda cambia solo dopo la conferma in MediFlow.',
        inputSchema: z.object({ agentRef: z.string().uuid(), extraction: z.string().min(1), fiscalCode: z.string().length(16), visitId: z.string().uuid(), transcription: z.string().optional() }).strict(), annotations,
    }, (args, context) => run({ command: 'deposita', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_riprendi_visita', {
        title: 'Riprendi un deposito', description: 'Riprendi l’invio degli stessi dati cifrati dopo un’interruzione.',
        inputSchema: z.object({ agentRef: z.string().uuid(), visitId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'riprendi', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_apri_conferma_visita', {
        title: 'Apri la conferma in MediFlow', description: 'Chiede a MediFlow di aprire il riquadro di una visita depositata. Il medico conferma nel riquadro.',
        inputSchema: z.object({ agentRef: z.string().uuid(), visitId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'apri-conferma', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_esito_conferma_visita', {
        title: 'Leggi l’esito della conferma', description: 'Legge l’esito con il riferimento restituito da MediFlow. Se è da verificare, guarda prima la scheda del paziente. Deposita di nuovo solo se la visita non c’è.',
        inputSchema: z.object({ agentRef: z.string().uuid(), reference: z.string().uuid() }).strict(), annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    }, (args, context) => run({ command: 'esito-conferma', ...args }, context.mcpReq.signal));
    return server;
}
