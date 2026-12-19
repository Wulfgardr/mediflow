import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { clinicalProjection, draftArguments, draftReceipt, proposalArguments, proposalReceipt, readArguments,
    startArguments, startReceipt, type DesktopCommand } from '../../aip/src/desktop-chat-channel.ts';
import { LOCAL_UI_CONTENT, LOCAL_UI_RESULT, localUiArgumentsSchema } from './local-ui-contract.ts';
import { desktopWorkflow, type DesktopStep } from './workflow.ts';

export const privacyBoundary = 'Cerca il paziente in MediFlow. Il testo scritto o dettato in chat arriva al fornitore prima del filtro. Usa solo i fatti confermati dal medico. Un deposito attende sempre la decisione del medico in MediFlow.';
export const unavailable = 'Operazione non disponibile. Verifica la richiesta nella scheda MediFlow.';
export type DesktopCall = DesktopCommand | { tool: 'catalog' } | { tool: 'navigate'; args: z.infer<typeof localUiArgumentsSchema> };
type Call = (command: DesktopCall, signal: AbortSignal) => Promise<unknown>;
export type DesktopCard = { uri: string; mimeType: string; html: string; meta: Record<string, unknown> };

const receipt = (text: string, state: DesktopStep) => ({ ...desktopWorkflow(state), content: [{ type: 'text' as const, text }] });
export const desktopFailure = () => ({ isError: true, ...receipt(unavailable, 'unavailable') });
const projection = z.strictObject({ projection: z.string().max(65536) });
const navigated = z.strictObject({ status: z.literal(LOCAL_UI_RESULT.status) });

export function createDesktopChatMcpServer(call: Call, authorized: boolean, card?: DesktopCard) {
    const server = new McpServer({ name: 'mediflow-desktop-chat', version: '1.0.0' }, { instructions: privacyBoundary });
    const run = async (command: DesktopCall, signal: AbortSignal, read: (value: unknown) => ReturnType<typeof receipt>) => {
        try { return read(await call(command, signal)); } catch { return desktopFailure(); }
    };
    const deposit = (output: z.infer<typeof draftReceipt> | z.infer<typeof proposalReceipt>) => receipt(JSON.stringify(output), output.status);
    server.registerTool('mediflow_apri', {
        title: 'Apri MediFlow', description: 'Apri la ricerca o una vista in MediFlow per scegliere il paziente.', inputSchema: localUiArgumentsSchema,
    }, (args, ctx) => run({ tool: 'navigate', args }, ctx.mcpReq.signal, value => {
        navigated.parse(value);
        return receipt(LOCAL_UI_CONTENT, 'navigate');
    }));
    if (!authorized) return server;
    const view = card ? { _meta: { ui: { resourceUri: card.uri } } } : {};
    if (card) server.registerResource('mediflow-desktop-card', card.uri, { title: 'MediFlow', mimeType: card.mimeType, _meta: card.meta },
        () => ({ contents: [{ uri: card.uri, mimeType: card.mimeType, text: card.html, _meta: card.meta }] }));
    server.registerTool('mediflow_richiedi', {
        title: 'Richiedi i dati della visita',
        description: 'Scegli una sezione. Per il microfono o un file audio già rivisto in MediFlow usa recorded_visit, senza inviare fatti. Mostra il codice da incollare sotto il testo dopo Prepara per la chat. Per i fatti raccolti qui usa reviewed_visit. Segna telefonate, terzi e digressioni senza includerne il contenuto. Per le altre richieste indica Azioni → Collega questa chat nella scheda.',
        inputSchema: startArguments, ...view,
    }, (args, ctx) => run({ tool: 'start', args }, ctx.mcpReq.signal, value => receipt(JSON.stringify(startReceipt.parse(value)), 'awaiting_web_consent')));
    server.registerTool('mediflow_leggi', {
        title: 'Leggi i dati autorizzati',
        description: 'Usa una sola volta il codice di consegna riportato dal medico. Conserva ordine e riferimenti dei fatti. Segnala se la lettura è parziale.',
        inputSchema: readArguments, ...view,
    }, (args, ctx) => run({ tool: 'read', args }, ctx.mcpReq.signal, value => {
        const bytes = projection.parse(value).projection;
        const data = clinicalProjection.parse(JSON.parse(bytes));
        if (JSON.stringify(data) !== bytes) throw new Error();
        return receipt(bytes, data.coverage === 'partial' ? 'partial' : data.facts.length ? 'read' : 'empty');
    }));
    server.registerTool('mediflow_bozza_visita', {
        title: 'Prepara la bozza di visita',
        description: 'Restituisci i riferimenti in ordine dalla revisione 0. Separa fatti del paziente, telefonate, interruzioni e terzi. Aggiorna con refine. Usa finish per depositare la sola nota in Da decidere.',
        inputSchema: draftArguments, ...view,
    }, (args, ctx) => run({ tool: 'draft', args }, ctx.mcpReq.signal, value => deposit(draftReceipt.parse(value))));
    server.registerTool('mediflow_proponi', {
        title: 'Deposita la nota con le proposte',
        description: 'Deposita una volta sola in Da decidere. Includi la nota con i riferimenti in ordine e le proposte di terapia (ATC, dose, unità), controllo (giorni da oggi) o diagnosi (ICD-11). In evidence indica i fatti di supporto o lascialo vuoto per un’ipotesi. Il medico decide ogni voce in MediFlow.',
        inputSchema: proposalArguments, ...view,
    }, (args, ctx) => run({ tool: 'propose', args }, ctx.mcpReq.signal, value => deposit(proposalReceipt.parse(value))));
    return server;
}
