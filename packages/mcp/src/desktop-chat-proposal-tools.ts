import type { McpServer } from '@modelcontextprotocol/server';
import { proposalArguments, proposalReceipt, type DesktopCommand } from '../../aip/src/desktop-chat-channel.ts';

export const PROPOSAL_OPERATIONS = ['visita.proponi.terapia', 'visita.proponi.controllo', 'visita.proponi.diagnosi'] as const;
type Call = (command: Extract<DesktopCommand, { tool: 'propose' }>, signal: AbortSignal) => Promise<unknown>;
type Reply = { content: { type: 'text'; text: string }[]; isError?: boolean };

export function registerDesktopProposalTools(server: McpServer, call: Call, failure: () => Reply, text: (value: string) => Reply,
    view: { _meta?: Record<string, unknown> } = {}) {
    server.registerTool('mediflow_proponi', {
        description: 'Deposita in Da decidere, con un solo invio, la nota di visita e le proposte di terapia (ATC, dose, unità), nuovo controllo (giorni da oggi) e diagnosi (ICD-11). Restituisci tutti i riferimenti in ordine come nella bozza. In evidence indica i fatti letti che sostengono la proposta; lascialo vuoto per una tua ipotesi. Nessun testo libero. Il medico decide ogni voce in MediFlow: la ricevuta attesta solo il deposito.',
        inputSchema: proposalArguments, ...view,
    }, async (args, ctx) => {
        try { return text(JSON.stringify(proposalReceipt.parse(await call({ tool: 'propose', args }, ctx.mcpReq.signal)))); }
        catch { return failure(); }
    });
}
