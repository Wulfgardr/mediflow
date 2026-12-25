/* bounded async ownership; timers do not preempt synchronous browser work. */
import { PreviewError } from './document-viewer-policy.ts';

export class PreviewScope {
    private readonly controller = new AbortController();
    private readonly timer: ReturnType<typeof setTimeout>;
    private readonly parent: AbortSignal;
    private readonly parentAbort: () => void;
    readonly signal: AbortSignal;

    constructor(parent: AbortSignal, timeoutMs: number) {
        this.parent = parent;
        this.signal = this.controller.signal;
        this.parentAbort = () => this.stop(parent.reason instanceof PreviewError ? parent.reason : new PreviewError('cancelled'));
        this.timer = setTimeout(() => this.stop(new PreviewError('timeout')), timeoutMs);
        parent.addEventListener('abort', this.parentAbort, { once: true });
        if (parent.aborted) this.parentAbort();
    }
    stop(error: PreviewError): void {
        if (!this.signal.aborted) this.controller.abort(error);
    }
    check(): void {
        if (this.signal.aborted) throw this.signal.reason;
    }
    onAbort(action: () => void): () => void {
        if (this.signal.aborted) { action(); return () => {}; }
        this.signal.addEventListener('abort', action, { once: true });
        return () => this.signal.removeEventListener('abort', action);
    }
    wait<T>(work: Promise<T>, releaseLate?: (value: T) => void): Promise<T> {
        return new Promise<T>((resolve, reject) => {
            let settled = false;
            const finish = (run: () => void) => {
                if (settled) return;
                settled = true;
                detach();
                run();
            };
            // Attach both handlers even when already aborted: no orphan rejection.
            work.then((value) => {
                if (settled) {
                    try { releaseLate?.(value); } catch { /* release is best-effort */ }
                    return;
                }
                finish(() => resolve(value));
            }, (error: unknown) => finish(() => reject(error)));
            let detach = () => {};
            detach = this.onAbort(() => finish(() => reject(this.signal.reason)));
        });
    }
    async yield(): Promise<void> {
        this.check();
        const { port1, port2 } = new MessageChannel();
        try {
            await this.wait(new Promise<void>((resolve) => { port1.onmessage = () => resolve(); port2.postMessage(null); }));
        } finally { port1.onmessage = null; port1.close(); port2.close(); }
        this.check();
    }
    finish(): void {
        clearTimeout(this.timer);
        this.parent.removeEventListener('abort', this.parentAbort);
    }
}
