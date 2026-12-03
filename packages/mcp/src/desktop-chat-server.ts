import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { clinicalProjection, draftArguments, draftReceipt, readArguments, startArguments, startReceipt,
    type DesktopCommand } from '../../aip/src/desktop-chat-channel.ts';
import { registerDesktopProposalTools } from './desktop-chat-proposal-tools.ts';
import { LOCAL_UI_CONTENT, LOCAL_UI_RESULT, localUiArgumentsSchema } from './local-ui-contract.ts';

export const privacyBoundary = 'Nomi e codice fiscale si cercano nel Web di MediFlow. Il testo digitato o dettato nella chat arriva al provider prima del filtro. MediFlow rilascia solo fatti codificati confermati nella scheda. Il medico decide in MediFlow se applicare la proposta.';
export const unavailable = 'Operazione non disponibile. Verifica la richiesta nella scheda MediFlow.';
export type DesktopCall = DesktopCommand | { tool: 'catalog' } | { tool: 'navigate'; args: z.infer<typeof localUiArgumentsSchema> };
type Call = (command: DesktopCall, signal: AbortSignal) => Promise<unknown>;
export type DesktopCard = { uri: string; mimeType: string; html: string; meta: Record<string, unknown> };

export function createDesktopChatMcpServer(call: Call, authorized: boolean, card?: DesktopCard) {
    const server = new McpServer({ name: 'mediflow-desktop-chat', version: '1.0.0' }, { instructions: privacyBoundary });
    const failure = () => ({ isError: true, content: [{ type: 'text' as const, text: unavailable }] });
    const text = (value: string) => ({ content: [{ type: 'text' as const, text: value }] });
    server.registerTool('mediflow_apri', {
        description: 'Apri la ricerca o una vista nel Web locale. Scegli lì il paziente.', inputSchema: localUiArgumentsSchema,
    }, async (args, ctx) => {
        try {
            const receipt = await call({ tool: 'navigate', args }, ctx.mcpReq.signal);
            if (!z.strictObject({ status: z.literal(LOCAL_UI_RESULT.status) }).safeParse(receipt).success) return failure();
            return text(LOCAL_UI_CONTENT);
        } catch { return failure(); }
    });
    if (!authorized) return server;
    const view = card ? { _meta: { ui: { resourceUri: card.uri } } } : {};
    if (card) server.registerResource('mediflow-desktop-card', card.uri, { title: 'MediFlow', mimeType: card.mimeType, _meta: card.meta },
        () => ({ contents: [{ uri: card.uri, mimeType: card.mimeType, text: card.html, _meta: card.meta }] }));
    server.registerTool('mediflow_richiedi', {
        description: 'Richiedi una sezione. Per una visita raccolta o corretta in chat usa reviewed_visit con i fatti codificati. Per la visita registrata e rivista nella scheda usa recorded_visit senza fatti. Segna telefonate, terzi e digressioni senza includerne il contenuto. Il medico seleziona i fatti del paziente nel Web. Mostragli il codice. ' + privacyBoundary,
        inputSchema: startArguments, ...view,
    }, async (args, ctx) => {
        try { return text(JSON.stringify(startReceipt.parse(await call({ tool: 'start', args }, ctx.mcpReq.signal)))); }
        catch { return failure(); }
    });
    server.registerTool('mediflow_leggi', {
        description: 'Ritira i dati con il codice di consegna che il medico ha portato dal Web in questa chat. Ogni codice vale per una sola lettura. Conserva ordine e riferimenti per la bozza.',
        inputSchema: readArguments, ...view,
    }, async (args, ctx) => {
        try {
            const value = await call({ tool: 'read', args }, ctx.mcpReq.signal);
            const bytes = z.strictObject({ projection: z.string().max(65536) }).parse(value).projection;
            if (JSON.stringify(clinicalProjection.parse(JSON.parse(bytes))) !== bytes) return failure();
            return text(bytes);
        } catch { return failure(); }
    });
    server.registerTool('mediflow_bozza_visita', {
        description: 'Rifinisci o deposita la visita. Inizia dalla revisione 0 e restituisci tutti i riferimenti in ordine. Isola telefonate, interruzioni e fatti di terzi. Usa finish per inviare la proposta a Da decidere.',
        inputSchema: draftArguments, ...view,
    }, async (args, ctx) => {
        try { return text(JSON.stringify(draftReceipt.parse(await call({ tool: 'draft', args }, ctx.mcpReq.signal)))); }
        catch { return failure(); }
    });
    registerDesktopProposalTools(server, call, failure, text, view);
    return server;
}
