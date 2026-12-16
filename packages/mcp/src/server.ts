/* @Codex */
import { McpServer } from '@modelcontextprotocol/server';
import {
  CAPABILITIES_TOOL_ID, CHECKUP_STATUS_TRANSITION_OPERATION_ID, FOLLOW_UP_PROPOSAL_OPERATION_ID,
  HEADLESS_STATUS_TOOL_ID, OPEN_LOOPS_OPERATION_ID,
  SEMANTIC_QUERY_OPERATION_ID, TERMINOLOGY_OPERATION_ID, capabilitiesOutputSchema, followUpProposalArgumentsSchema,
  followUpProposalOutputSchema, headlessStatusOutputSchema, openLoopsArgumentsSchema, openLoopsOutputSchema,
  semanticQueryArgumentsSchema, semanticQueryOutputSchema, systemArgumentsSchema, terminologyArgumentsSchema,
  terminologyOutputSchema,
  checkupStatusTransitionArgumentsSchema, checkupStatusTransitionOutputSchema,
  PATIENT_PROFILE_QUERY_OPERATION_ID, patientProfileQueryArgumentsSchema, patientProfileQueryOutputSchema,
} from './contracts.ts';
import { OperationClientError, createOperationClient } from './operation-client.ts';

import { workflow, type WorkflowStep } from './workflow.ts';

const annotations = Object.freeze({ readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false });
const proposalAnnotations = Object.freeze({ ...annotations, idempotentHint: false });
const failures = {
  host_unbound: 'host_unbound', protocol_invalid: 'protocol_invalid', operation_denied: 'denied',
  cancelled: 'cancelled', timeout: 'timeout', service_failed: 'unavailable', operation_unavailable: 'unavailable',
} as const;
const toolError = (error: unknown) => {
  const code = error instanceof OperationClientError ? error.denialCode ?? error.code : 'operation_unavailable';
  const safe = Object.hasOwn(failures, code) ? code as keyof typeof failures : 'operation_unavailable';
  const meta = workflow('headless', failures[safe]);
  return { isError: true as const, ...meta, content: [
    { type: 'text' as const, text: `MediFlow operation denied: ${safe}.` },
    { type: 'text' as const, text: meta._meta['mediflow/workflow'].hint },
  ] };
};

const read = (output: { items: readonly unknown[]; truncated?: boolean }): WorkflowStep =>
  output.truncated ? 'partial' : output.items.length ? 'read' : 'empty';

export async function createUsefulMcpServer() {
  const server = new McpServer({ name: 'mediflow-intelligent-host', version: '0.8.5' }, {
    instructions: 'Usa le funzioni del catalogo. Riporta le letture parziali come tali. Le proposte attendono la decisione del medico in MediFlow. Se manca il collegamento, chiedi di aprire e sbloccare MediFlow.',
  });
  type Client = ReturnType<typeof createOperationClient>;
  let client: Client | null = null;
  try { client = createOperationClient(); } catch { client = null; }
  const run = async <T extends Record<string, unknown>>(execute: (client: Client) => Promise<T>, present: (output: T) => [WorkflowStep, string]) => {
    try {
      if (!client) throw new OperationClientError('host_unbound');
      const output = await execute(client);
      const [state, text] = present(output);
      return { ...workflow('headless', state), content: [{ type: 'text' as const, text }], structuredContent: output };
    } catch (error) { return toolError(error); }
  };
  server.registerTool(HEADLESS_STATUS_TOOL_ID, {
    title: 'Verifica il collegamento a MediFlow', description: 'Controlla la connessione locale senza leggere schede cliniche.',
    inputSchema: systemArgumentsSchema, outputSchema: headlessStatusOutputSchema, annotations,
    _meta: { 'mediflow/maximumStage': 'read_only', 'mediflow/surfaceKind': 'rpc_status' },
  }, (_, ctx) => run(c => c.status(ctx.mcpReq.signal), () => ['ready', 'MediFlow è collegato. Consulta le funzioni disponibili.']));
  server.registerTool(CAPABILITIES_TOOL_ID, {
    title: 'Funzioni disponibili', description: 'Elenca le operazioni consentite in questa sessione e i rispettivi limiti.',
    inputSchema: systemArgumentsSchema, outputSchema: capabilitiesOutputSchema, annotations,
    _meta: { 'mediflow/maximumStage': 'read_only', 'mediflow/surfaceKind': 'rpc_catalog' },
  }, (_, ctx) => run(c => c.publicCatalog(ctx.mcpReq.signal), out => ['ready', `Funzioni disponibili · ${out.operations.length}`]));
  server.registerTool(TERMINOLOGY_OPERATION_ID, {
    title: 'Cerca un codice', description: 'Cerca nei cataloghi locali LOINC e UCUM, senza aprire una scheda.',
    inputSchema: terminologyArgumentsSchema, outputSchema: terminologyOutputSchema, annotations,
    _meta: { 'mediflow/capabilityId': TERMINOLOGY_OPERATION_ID, 'mediflow/maximumStage': 'read_only' },
  }, (args, ctx) => run(c => c.searchTerminology(args, ctx.mcpReq.signal), out => [read(out),
    out.items.length ? `Codici trovati · ${out.items.length}` : 'Nessun codice trovato. Prova un altro termine.']));
  server.registerTool(OPEN_LOOPS_OPERATION_ID, {
    title: 'Cosa resta da seguire', description: 'Leggi attività aperte e scadenze del paziente selezionato in MediFlow.',
    inputSchema: openLoopsArgumentsSchema, outputSchema: openLoopsOutputSchema, annotations,
    _meta: { 'mediflow/capabilityId': OPEN_LOOPS_OPERATION_ID, 'mediflow/maximumStage': 'read_only' },
  }, (_, ctx) => run(c => c.readOpenLoops(ctx.mcpReq.signal), out => [read(out), out.truncated
    ? `Attività aperte · ${out.items.length} (elenco parziale). Controlla la scheda completa in MediFlow.`
    : out.items.length ? `Attività aperte · ${out.items.length}` : 'Nessuna attività aperta nella selezione.']));
  server.registerTool(FOLLOW_UP_PROPOSAL_OPERATION_ID, {
    title: 'Prepara il riesame delle attività aperte', description: 'Prepara proposte per il medico. La scheda resta invariata.',
    inputSchema: followUpProposalArgumentsSchema, outputSchema: followUpProposalOutputSchema, annotations: proposalAnnotations,
    _meta: { 'mediflow/capabilityId': FOLLOW_UP_PROPOSAL_OPERATION_ID, 'mediflow/maximumStage': 'proposal_only' },
  }, (args, ctx) => run(c => c.proposeOpenLoopsFollowUp(args, ctx.mcpReq.signal), out => [
    out.receipt.truncated ? 'partial' : out.items.length ? 'preview' : 'empty',
    `Proposte da rivedere · ${out.items.length}${out.receipt.truncated ? ' (elenco parziale)' : ''}. Nessuna modifica alla scheda.`]));
  server.registerTool(SEMANTIC_QUERY_OPERATION_ID, {
    title: 'Leggi codici e attività insieme', description: 'Esegui al massimo due letture tra terminologia e attività aperte.',
    inputSchema: semanticQueryArgumentsSchema, outputSchema: semanticQueryOutputSchema, annotations,
    _meta: { 'mediflow/capabilityId': SEMANTIC_QUERY_OPERATION_ID,
      'mediflow/maximumStage': 'read_only', 'mediflow/surfaceKind': 'bounded_orchestration' },
  }, (args, ctx) => run(c => c.executeSemanticQuery(args, ctx.mcpReq.signal), out => {
    const results = out.steps.map(step => read(step.output));
    const partial = results.includes('partial');
    return [partial ? 'partial' : results.includes('read') ? 'read' : 'empty',
      `Letture completate · ${out.steps.length}${partial ? ' (elenco parziale)' : ''}. Nessuna modifica alla scheda.`];
  }));
  server.registerTool(CHECKUP_STATUS_TRANSITION_OPERATION_ID, {
    title: 'Prepara la modifica di un controllo', description: 'Crea un’anteprima. Il medico conferma separatamente in MediFlow.',
    inputSchema: checkupStatusTransitionArgumentsSchema, outputSchema: checkupStatusTransitionOutputSchema, annotations: proposalAnnotations,
    _meta: { 'mediflow/capabilityId': CHECKUP_STATUS_TRANSITION_OPERATION_ID,
      'mediflow/maximumStage': 'proposal_only', 'mediflow/surfaceKind': 'trusted_ui_confirmation_required' },
  }, (args, ctx) => run(c => c.previewCheckupStatusTransition(args, ctx.mcpReq.signal), out => out.outcome === 'proposed'
    ? ['confirm', 'Anteprima pronta. Conferma la modifica del controllo in MediFlow.']
    : ['denied', 'Anteprima non disponibile. Verifica il controllo in MediFlow.']));
  server.registerTool(PATIENT_PROFILE_QUERY_OPERATION_ID, {
    title: 'Leggi il profilo o le note', description: 'Usa solo la selezione e la parte di scheda autorizzate. Indica il paziente con patientAlias.',
    inputSchema: patientProfileQueryArgumentsSchema, outputSchema: patientProfileQueryOutputSchema, annotations,
    _meta: { 'mediflow/capabilityId': PATIENT_PROFILE_QUERY_OPERATION_ID, 'mediflow/maximumStage': 'read_only' },
  }, (args, ctx) => run(c => c.readPatientProfile(args, ctx.mcpReq.signal), out => {
    const empty = out.projection === 'notes' && !out.profile.notes?.trim();
    const label = empty ? 'Nessuna nota nella selezione.' : out.projection === 'notes' ? 'Note lette.' : 'Profilo letto.';
    return [empty ? 'empty' : 'read', out.patientAlias ? `${out.patientAlias} · ${label}` : label];
  }));
  return Object.freeze({ server, close: () => client?.close() });
}
