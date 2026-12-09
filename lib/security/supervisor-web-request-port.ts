import 'server-only';

import { types } from 'node:util';

const TIMEOUT_MS = 5_000;
export type SupervisorWebTerminalReason = 'protocol_invalid' | 'timeout' | 'web_disconnect';
export type SupervisorWebRequestSources = Readonly<{
  randomBytes(size: number): unknown;
  sendWeb(frame: string, complete: (error: Error | null) => void): unknown;
  schedule(delayMs: number, callback: () => void): unknown;
  onTerminal(reason: SupervisorWebTerminalReason): unknown;
}>;
type Frame = Readonly<Record<string, unknown>>;
type Protocol<Response extends Frame> = Readonly<{
  schemaVersion: string;
  requestRefPrefix: string;
  resultType: string;
  unavailable(options?: ErrorOptions): Error;
  encodeRequest(requestRef: string, input: unknown): string;
  decode(frame: string): Response;
  admitRequestRef?(requestRef: string): void;
}>;
type Pending<Response> = { requestRef: string; resolve(value: Response): void; reject(error: Error): void; cancel: () => void };

function faultOf(action: () => unknown): unknown {
  try { action(); return undefined; } catch (fault) { return fault; }
}
function discard(value: unknown): boolean {
  if (!types.isPromise(value)) return false;
  faultOf(() => Promise.prototype.then.call(value, undefined, () => undefined));
  return true;
}

export function createSupervisorWebRequestPort<Response extends Frame>(sources: SupervisorWebRequestSources,
  protocol: Protocol<Response>) {
  const unavailable = (cause?: unknown): Error => protocol.unavailable(cause === undefined ? undefined : { cause });
  const prefix = `{"schemaVersion":"${protocol.schemaVersion}"`;
  let terminal = false, pending: Pending<Response> | null = null;
  const finish = (reason?: SupervisorWebTerminalReason, cause?: unknown): boolean => {
    if (terminal) return false;
    terminal = true;
    const current = pending; pending = null;
    const cancelFault = faultOf(() => current?.cancel());
    current?.reject(unavailable(cause ?? cancelFault));
    if (reason) faultOf(() => discard(sources.onTerminal(reason)));
    return true;
  };
  const nextRequestRef = (): string => {
    let bytes: unknown;
    try { bytes = sources.randomBytes(16); } catch (cause) { throw unavailable(cause); }
    if (discard(bytes) || !(bytes instanceof Uint8Array) || types.isProxy(bytes) || bytes.byteLength !== 16) {
      throw unavailable();
    }
    const requestRef = `${protocol.requestRefPrefix}${Buffer.from(bytes).toString('hex')}`;
    protocol.admitRequestRef?.(requestRef);
    return requestRef;
  };
  const request = (input: unknown, signal?: AbortSignal): Promise<Response> => {
    if (terminal || pending) return Promise.reject(unavailable());
    if (signal?.aborted) { finish('timeout'); return Promise.reject(unavailable()); }
    let requestRef: string, frame: string;
    try {
      requestRef = nextRequestRef();
      frame = protocol.encodeRequest(requestRef, input);
    } catch (cause) { return Promise.reject(unavailable(cause)); }
    return new Promise<Response>((resolve, reject) => {
      let cancel: unknown, scheduling = true, fired = false;
      try { cancel = sources.schedule(TIMEOUT_MS, () => {
        if (scheduling) { fired = true; return; } finish('timeout');
      }); }
      catch (cause) { finish('web_disconnect', cause); reject(unavailable(cause)); return; }
      scheduling = false;
      if (typeof cancel !== 'function' || types.isProxy(cancel) || types.isAsyncFunction(cancel)) {
        finish('web_disconnect'); reject(unavailable()); return;
      }
      const timerCancel = cancel;
      const cancelTimer = (): unknown => Reflect.apply(timerCancel, undefined, []);
      if (fired) { faultOf(cancelTimer);
        finish('timeout'); reject(unavailable()); return; }
      const onAbort = () => { finish('timeout'); };
      signal?.addEventListener('abort', onAbort, { once: true });
      const cancelAll = () => { signal?.removeEventListener('abort', onAbort); cancelTimer(); };
      pending = { requestRef, resolve, reject, cancel: cancelAll };
      try {
        const sent = sources.sendWeb(frame, (error) => { if (error) finish('web_disconnect', error); });
        if (discard(sent)) finish('web_disconnect');
      } catch (cause) { finish('web_disconnect', cause); }
    });
  };
  const acceptWebFrame = (frame: unknown): boolean => {
    if (typeof frame !== 'string' || !frame.startsWith(prefix)) return false;
    if (terminal) return true;
    let response: Response;
    try { response = protocol.decode(frame); }
    catch (cause) { finish('protocol_invalid', cause); return true; }
    const current = pending;
    if (!current || response.type !== protocol.resultType || response.requestRef !== current.requestRef) {
      finish('protocol_invalid'); return true;
    }
    pending = null;
    try { current.cancel(); } catch (cause) { finish('protocol_invalid', cause); return true; }
    current.resolve(response); return true;
  };
  return Object.freeze({ request, acceptWebFrame, close: finish });
}
