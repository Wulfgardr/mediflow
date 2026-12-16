import { McpServer, type CallToolResult } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { workflow, type WorkflowStep } from '../../mcp/src/workflow.ts';
import { AGENT_OPERATIONS } from '../../../lib/agent-mandate-contract.ts';
import { agentCommandFailure, executeAgentCommand, type AgentCommand } from './commands.ts';

export function registerAgentMandateTool(server: McpServer, retrieve: (agentRef: string, signal: AbortSignal) => Promise<CallToolResult>) {
    server.registerTool('mediflow_ritira_mandato', {
        title: 'Ritira il mandato', description: 'Conserva il mandato emesso all’ultimo sblocco per un client già registrato.',
        inputSchema: z.object({ agentRef: z.string().uuid() }).strict(),
        annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    }, ({ agentRef }, context) => retrieve(agentRef, context.mcpReq.signal));
}

export function createAgentVisitMcpServer(directory?: string) {
    const server = new McpServer({ name: 'mediflow-visit-agent', version: '1.0.0' }, {
        instructions: 'Prima collega l’agente e verifica il mandato. Dopo un’interruzione riprendi la stessa visita. Un deposito chiuso attende ancora la decisione del medico in MediFlow.',
    });
    const run = async (command: AgentCommand, signal: AbortSignal) => {
        try {
            const result = await executeAgentCommand(command, directory, signal);
            const state: WorkflowStep = 'status' in result
                ? result.status === 'closed' ? 'deposited' : result.status === 'open' ? 'interrupted' : result.status
                : 'approved';
            return { ...workflow('visit_agent', state), content: [{ type: 'text' as const, text: JSON.stringify(result) }], structuredContent: result };
        } catch (error) {
            const failure = agentCommandFailure(error);
            return { ...workflow('visit_agent', 'visitId' in failure ? 'interrupted' : 'denied'),
                isError: true as const, content: [{ type: 'text' as const, text: JSON.stringify(failure) }] };
        }
    };
    const annotations = { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false };
    server.registerTool('mediflow_collega', {
        title: 'Collega un agente', description: 'Chiede un codice da approvare nella pagina Agenti di MediFlow.',
        inputSchema: z.object({ origin: z.string(), name: z.string().min(1).max(80), operations: z.array(z.enum(AGENT_OPERATIONS)).optional() }).strict(), annotations,
    }, (args, context) => run({ command: 'collega', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_completa_collegamento', {
        title: 'Completa il collegamento', description: 'Conserva la credenziale privata dopo l’approvazione del codice nella pagina Agenti.',
        inputSchema: z.object({ requestId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'completa', ...args }, context.mcpReq.signal));
    registerAgentMandateTool(server, (agentRef, signal) => run({ command: 'ritira', agentRef }, signal));
    server.registerTool('mediflow_deposita_visita', {
        title: 'Deposita la visita', description: 'Deposita l’estrazione preparata, i PDF e la trascrizione. Lo stato closed indica solo che il deposito è completo. Apri la conferma in MediFlow.',
        inputSchema: z.object({ agentRef: z.string().uuid(), extraction: z.string().min(1), fiscalCode: z.string().length(16), visitId: z.string().uuid(), transcription: z.string().optional() }).strict(), annotations,
    }, (args, context) => run({ command: 'deposita', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_riprendi_visita', {
        title: 'Riprendi un deposito', description: 'Ritenta le stesse buste cifrate della visita dopo un’interruzione.',
        inputSchema: z.object({ agentRef: z.string().uuid(), visitId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'riprendi', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_apri_conferma_visita', {
        title: 'Apri la conferma in MediFlow', description: 'Chiede a MediFlow di aprire il riquadro di una visita depositata. Il medico conferma nel riquadro.',
        inputSchema: z.object({ agentRef: z.string().uuid(), visitId: z.string().uuid() }).strict(), annotations: { ...annotations, idempotentHint: true },
    }, (args, context) => run({ command: 'apri-conferma', ...args }, context.mcpReq.signal));
    server.registerTool('mediflow_esito_conferma_visita', {
        title: 'Leggi l’esito della conferma', description: 'Legge lo stato usando il riferimento restituito da MediFlow.',
        inputSchema: z.object({ agentRef: z.string().uuid(), reference: z.string().uuid() }).strict(), annotations: { ...annotations, readOnlyHint: true, idempotentHint: true },
    }, (args, context) => run({ command: 'esito-conferma', ...args }, context.mcpReq.signal));
    return server;
}
