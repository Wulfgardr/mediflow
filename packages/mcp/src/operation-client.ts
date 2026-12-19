/* @Codex */
import { z } from 'zod';
import {
  AIP_BOOTSTRAP_BIND_MAX_FRAME_BYTES_V1, AIP_BOOTSTRAP_BIND_SCHEMA_V1, AIP_BOOTSTRAP_ENV_KEY_V1,
  AIP_BOOTSTRAP_REQUEST_SCHEMA_V1, AIP_BOOTSTRAP_RESULT_SCHEMA_V1,
  AIP_OPERATION_RPC_AUTHENTICATED_ENV_V1, AIP_OPERATION_RPC_ENV_KEY_V1, AIP_OPERATION_RPC_LATE_BIND_ENV_V1,
} from '../../aip/src/child-ipc-contract.ts';
import {
  HEADLESS_STATUS, OPERATIONS, matchesOperation, boundOperationsSchema,
  RPC_REQUEST_SCHEMA, RPC_RESULT_SCHEMA, TERMINOLOGY_OPERATION_ID, followUpProposalArgumentsSchema,
  followUpProposalOutputSchema, openLoopsOutputSchema, publicCatalog, rpcOperationSchema,
  semanticQueryArgumentsSchema, semanticQueryOutputSchema,
  terminologyArgumentsSchema, terminologyOutputSchema,
  checkupStatusTransitionArgumentsSchema, checkupStatusTransitionOutputSchema,
  patientProfileQueryArgumentsSchema, patientProfileQueryOutputSchema,
  type OperationDescriptor,
} from './contracts.ts';

const MAX_FRAME_BYTES = 64 * 1024;
const MAX_REQUESTS = 256;
const REQUEST_TIMEOUT_MS = 1_000;
const encoder = new TextEncoder();
const requestIdSchema = z.string().regex(/^rpc_[a-z0-9][a-z0-9_-]{0,63}$/u);
const header = { schemaVersion: z.literal(RPC_RESULT_SCHEMA), requestId: requestIdSchema };
const baseResultSchema = z.object({ ...header, outcome: z.enum(['completed', 'denied', 'cancelled']) });
const catalogReply = z.strictObject({ ...header, outcome: z.literal('completed'),
  result: z.strictObject({ operations: boundOperationsSchema }) });
const callReply = z.discriminatedUnion('outcome', [
  z.strictObject({ ...header, outcome: z.literal('completed'), result: z.strictObject({ operation: rpcOperationSchema, value: z.unknown() }) }),
  z.strictObject({ ...header, outcome: z.literal('denied'), denialCode: z.string().max(64) }),
]);

function payload(descriptor: OperationDescriptor, values: object = {}) {
  return { schemaVersion: descriptor.inputSchema, operationId: descriptor.operationId, ...values };
}
type Terminology = z.infer<typeof terminologyArgumentsSchema>;
const search = (args: Terminology) => payload(OPERATIONS.terminology, { ...args, query: args.query.trim().replace(/\s+/gu, ' ') });
const matchesSearch = (args: Terminology, out: z.infer<typeof terminologyOutputSchema>) =>
  out.items.length <= args.limit && out.receipt.system === args.system;

type Pending = { resolve: (value: unknown) => void; reject: (error: OperationClientError) => void;
  timer: ReturnType<typeof setTimeout>; abort?: () => void };

export type OperationClientErrorCode = 'host_unbound' | 'protocol_invalid' | 'operation_denied' | 'cancelled';
export class OperationClientError extends Error {
  constructor(public readonly code: OperationClientErrorCode, public readonly denialCode?: string) {
    super(`MediFlow operation unavailable: ${code}`); this.name = 'OperationClientError';
  }
}

export function createOperationClient() {
  const channel = process;
  const bootstrapRef = channel.env[AIP_BOOTSTRAP_ENV_KEY_V1];
  const rpcMode = channel.env[AIP_OPERATION_RPC_ENV_KEY_V1];
  const validBootstrap = typeof bootstrapRef === 'string' && /^aipb_[0-9a-f]{32}$/u.test(bootstrapRef);
  const lateBindable = rpcMode === AIP_OPERATION_RPC_LATE_BIND_ENV_V1 && bootstrapRef === undefined;
  if (typeof channel.send !== 'function' || channel.connected !== true
      || (!validBootstrap && !lateBindable)
      || (validBootstrap && rpcMode !== 'inherited_child_ipc_v1'
        && rpcMode !== AIP_OPERATION_RPC_AUTHENTICATED_ENV_V1)) {
    throw new OperationClientError('host_unbound');
  }
  const pending = new Map<string, Pending>();
  let sequence = 0;
  let closed = false;
  let state: 'unbound' | 'bootstrapping' | 'authenticated' = rpcMode === 'inherited_child_ipc_v1'
    ? 'authenticated' : validBootstrap ? 'bootstrapping' : 'unbound';
  let resolveBootstrap = (): void => undefined;
  let rejectBootstrap: (error: OperationClientError) => void = () => undefined;
  let bootstrapReady: Promise<void> | null = state === 'authenticated' ? Promise.resolve() : null;
  let bootstrapTimer: ReturnType<typeof setTimeout> | null = null;
  const failPending = (error: OperationClientError) => {
    for (const entry of pending.values()) { clearTimeout(entry.timer); entry.abort?.(); entry.reject(error); }
    pending.clear();
  };
  const onDisconnect = () => {
    if (closed) return;
    const error = new OperationClientError('host_unbound');
    closed = true; channel.off('message', onMessage); failPending(error); rejectBootstrap(error);
  };
  const terminal = (error: OperationClientError) => {
    if (closed) return;
    closed = true; channel.off('message', onMessage); channel.off('disconnect', onDisconnect); failPending(error);
    rejectBootstrap(error);
    if (bootstrapTimer) { clearTimeout(bootstrapTimer); bootstrapTimer = null; }
    if (channel.connected && typeof channel.disconnect === 'function') channel.disconnect();
  };
  const invalid = (): never => {
    const error = new OperationClientError('protocol_invalid'); terminal(error); throw error;
  };
  const onMessage = (frame: unknown) => {
    const max = state === 'unbound' ? AIP_BOOTSTRAP_BIND_MAX_FRAME_BYTES_V1 : MAX_FRAME_BYTES;
    if (typeof frame !== 'string' || Buffer.byteLength(frame, 'utf8') > max) {
      terminal(new OperationClientError('protocol_invalid')); return;
    }
    let decoded: unknown;
    try { decoded = JSON.parse(frame); } catch { terminal(new OperationClientError('protocol_invalid')); return; }
    if (state === 'unbound') {
      const bind = z.object({ schemaVersion: z.literal(AIP_BOOTSTRAP_BIND_SCHEMA_V1), operation: z.literal('bind'),
        bootstrapRef: z.string().regex(/^aipb_[0-9a-f]{32}$/u) }).strict().safeParse(decoded);
      if (!bind.success) { terminal(new OperationClientError('protocol_invalid')); return; }
      beginBootstrap(bind.data.bootstrapRef);
      return;
    }
    if (state === 'bootstrapping') {
      const connected = z.object({ schemaVersion: z.literal(AIP_BOOTSTRAP_RESULT_SCHEMA_V1),
        outcome: z.literal('connected') }).strict().safeParse(decoded);
      if (!connected.success) { terminal(new OperationClientError('protocol_invalid')); return; }
      state = 'authenticated';
      if (bootstrapTimer) { clearTimeout(bootstrapTimer); bootstrapTimer = null; }
      resolveBootstrap();
      return;
    }
    const parsed = baseResultSchema.safeParse(decoded);
    if (!parsed.success) { terminal(new OperationClientError('protocol_invalid')); return; }
    const entry = pending.get(parsed.data.requestId);
    if (!entry) return;
    pending.delete(parsed.data.requestId); clearTimeout(entry.timer); entry.abort?.(); entry.resolve(decoded);
  };
  channel.on('message', onMessage); channel.once('disconnect', onDisconnect);

  const nextId = (label: string) => {
    sequence += 1;
    if (sequence > MAX_REQUESTS) return invalid();
    return `rpc_mcp_${label}_${sequence}`;
  };
  const publish = (frame: object) => {
    if (closed || typeof channel.send !== 'function' || channel.connected !== true) {
      throw new OperationClientError('host_unbound');
    }
    const encoded = JSON.stringify(frame);
    if (Buffer.byteLength(encoded, 'utf8') > MAX_FRAME_BYTES) throw new OperationClientError('protocol_invalid');
    try { channel.send(encoded); } catch { throw new OperationClientError('host_unbound'); }
  };
  const exchangeBound = (frame: Record<string, unknown>, label: string, signal?: AbortSignal,
    cancelOnTimeout = false): Promise<unknown> => {
    const requestId = nextId(label);
    if (signal?.aborted) return Promise.reject(new OperationClientError('cancelled'));
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (!pending.delete(requestId)) return;
        abort?.();
        if (cancelOnTimeout) {
          try { publish({ schemaVersion: RPC_REQUEST_SCHEMA, method: 'cancel',
            requestId: nextId('cancel'), targetRequestId: requestId }); } catch { /* channel is already terminal */ }
          reject(new OperationClientError('operation_denied', 'timeout'));
        } else reject(new OperationClientError('protocol_invalid'));
      }, REQUEST_TIMEOUT_MS);
      timer.unref();
      const abort = signal ? () => signal.removeEventListener('abort', onAbort) : undefined;
      const onAbort = () => {
        if (!pending.delete(requestId)) return;
        clearTimeout(timer); abort?.();
        try { publish({ schemaVersion: RPC_REQUEST_SCHEMA, method: 'cancel',
          requestId: nextId('cancel'), targetRequestId: requestId }); } catch { /* already terminal */ }
        reject(new OperationClientError('cancelled'));
      };
      pending.set(requestId, { resolve, reject, timer, abort });
      signal?.addEventListener('abort', onAbort, { once: true });
      try { publish({ schemaVersion: RPC_REQUEST_SCHEMA, ...frame, requestId }); }
      catch (error) { pending.delete(requestId); clearTimeout(timer); abort?.(); reject(error as OperationClientError); }
    });
  };
  const exchange = (frame: Record<string, unknown>, label: string, signal?: AbortSignal,
    cancelOnTimeout = false): Promise<unknown> => {
    if (state === 'unbound' || (lateBindable && state !== 'authenticated') || !bootstrapReady) {
      return Promise.reject(new OperationClientError('host_unbound'));
    }
    return bootstrapReady.then(() => exchangeBound(frame, label, signal, cancelOnTimeout));
  };
  const catalog = async (signal?: AbortSignal) => {
    const reply = catalogReply.safeParse(await exchange({ method: 'catalog' }, 'catalog', signal));
    return reply.success ? reply.data.result.operations : invalid();
  };
  const run = async <T>(descriptor: OperationDescriptor, input: object, schema: z.ZodType<T>, signal?: AbortSignal) => {
    if (!(await catalog(signal)).includes(descriptor)) throw new OperationClientError('operation_denied');
    const frame = await exchange({ method: 'call', operationId: descriptor.operationId, input }, 'call', signal, true);
    const reply = callReply.safeParse(frame);
    if (!reply.success) return invalid();
    if (reply.data.outcome === 'denied') throw new OperationClientError('operation_denied', reply.data.denialCode);
    if (!matchesOperation(reply.data.result.operation, descriptor)) return invalid();
    const output = schema.safeParse(reply.data.result.value);
    return output.success ? output.data : invalid();
  };

  function beginBootstrap(reference: string): void {
    state = 'bootstrapping';
    bootstrapReady = new Promise<void>((resolve, reject) => {
      resolveBootstrap = resolve; rejectBootstrap = reject;
    });
    void bootstrapReady.catch(() => undefined);
    bootstrapTimer = setTimeout(() => terminal(new OperationClientError('host_unbound')), REQUEST_TIMEOUT_MS);
    bootstrapTimer.unref();
    try {
      publish({ schemaVersion: AIP_BOOTSTRAP_REQUEST_SCHEMA_V1, operation: 'bootstrap', bootstrapRef: reference });
    } catch { terminal(new OperationClientError('host_unbound')); }
  }
  if (state === 'bootstrapping') beginBootstrap(bootstrapRef as string);

  return Object.freeze({
    catalog,
    status: async (signal?: AbortSignal) => { await catalog(signal); return HEADLESS_STATUS; },
    publicCatalog: async (signal?: AbortSignal) => publicCatalog(await catalog(signal)),
    searchTerminology: async (argumentsValue: unknown, signal?: AbortSignal) => {
      const args = terminologyArgumentsSchema.parse(argumentsValue);
      const out = await run(OPERATIONS.terminology, search(args), terminologyOutputSchema, signal);
      return matchesSearch(args, out) ? out : invalid();
    },
    readOpenLoops: (signal?: AbortSignal) =>
      run(OPERATIONS.openLoops, payload(OPERATIONS.openLoops), openLoopsOutputSchema, signal),
    proposeOpenLoopsFollowUp: async (argumentsValue: unknown, signal?: AbortSignal) => {
      const args = followUpProposalArgumentsSchema.parse(argumentsValue);
      return run(OPERATIONS.followUp, payload(OPERATIONS.followUp, args), followUpProposalOutputSchema, signal);
    },
    previewCheckupStatusTransition: async (argumentsValue: unknown, signal?: AbortSignal) => {
      const args = checkupStatusTransitionArgumentsSchema.parse(argumentsValue);
      return run(OPERATIONS.checkup, payload(OPERATIONS.checkup, args), checkupStatusTransitionOutputSchema, signal);
    },
    readPatientProfile: async (argumentsValue: unknown, signal?: AbortSignal) => {
      const input = patientProfileQueryArgumentsSchema.parse(argumentsValue);
      const output = await run(OPERATIONS.profile, input, patientProfileQueryOutputSchema, signal);
      if (output.projection !== input.projection
        || (input.kind === 'open' && output.currentness.selectionEpoch !== input.expectedSelectionEpoch)
        || (input.kind === 'read' && (output.handle !== input.handle || output.currentness.revision !== input.expectedRevision))) return invalid();
      return output;
    },
    executeSemanticQuery: async (argumentsValue: unknown, signal?: AbortSignal) => {
      const args = semanticQueryArgumentsSchema.parse(argumentsValue);
      const steps = args.steps.map(step => ({ ...step,
        input: step.operationId === TERMINOLOGY_OPERATION_ID ? search(step.input) : payload(OPERATIONS.openLoops) }));
      const output = await run(OPERATIONS.semantic, payload(OPERATIONS.semantic, { ...args, steps }), semanticQueryOutputSchema, signal);
      if (output.steps.length !== args.steps.length || output.receipt.durationMs > args.budget.maxDurationMs
        || encoder.encode(JSON.stringify(output)).byteLength > args.budget.maxOutputBytes) return invalid();
      for (const [index, step] of output.steps.entries()) {
        const requested = args.steps[index]!;
        if (step.stepRef !== requested.stepRef || step.operationId !== requested.operationId) return invalid();
        if (step.operationId === TERMINOLOGY_OPERATION_ID && requested.operationId === TERMINOLOGY_OPERATION_ID
          && !matchesSearch(requested.input, step.output)) return invalid();
      }
      return output;
    },
    close: () => {
      terminal(new OperationClientError('host_unbound'));
    },
  });
}
