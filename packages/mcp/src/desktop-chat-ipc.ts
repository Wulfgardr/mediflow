import { addAbortListener } from 'node:events';
import type { DesktopCall } from './desktop-chat-server.ts';

export const desktopRpc = Object.freeze({ operationId: 'mediflow.desktop_chat.v1', capabilityId: 'desktop_chat',
    serviceRef: 'mediflow.desktop_chat', maximumStage: 'proposal_only' });
export function desktopIpcRequest(command: DesktopCall, signal: AbortSignal) {
    if (!process.connected || !process.send || signal.aborted) return Promise.reject(new Error('unavailable'));
    const requestId = 'rpc_' + crypto.randomUUID();
    return new Promise<unknown>((resolve, reject) => {
        const finish = (value?: unknown) => {
            clearTimeout(timer);
            listener[Symbol.dispose]();
            process.off('disconnect', cancel);
            process.off('message', receive);
            if (value === undefined) reject(new Error('unavailable')); else resolve(value);
        };
        const receive = (wire: unknown) => {
            if (typeof wire !== 'string' || Buffer.byteLength(wire) > 65536) return finish();
            try {
                const frame = JSON.parse(wire);
                if (frame.requestId !== requestId) return;
                finish(frame.schemaVersion === 'mediflow.aip.operation.result.v1' && frame.outcome === 'completed'
                    && frame.result?.operation?.operationId === desktopRpc.operationId ? frame.result.value : undefined);
            } catch { finish(); }
        };
        const cancel = () => {
            if (process.connected) process.send?.(JSON.stringify({ schemaVersion: 'mediflow.aip.operation.request.v1', method: 'cancel',
                requestId: 'rpc_' + crypto.randomUUID(), targetRequestId: requestId }), undefined, undefined, () => {});
            finish();
        };
        const timer = setTimeout(cancel, 16_000);
        const listener = addAbortListener(signal, cancel);
        process.on('message', receive);
        process.once('disconnect', cancel);
        try {
            process.send!(JSON.stringify({ schemaVersion: 'mediflow.aip.operation.request.v1', method: 'call', requestId,
                operationId: desktopRpc.operationId, input: command }), undefined, undefined, error => { if (error) finish(); });
        } catch { finish(); }
    });
}
