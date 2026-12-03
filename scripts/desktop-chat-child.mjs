import { Transform } from 'node:stream';
import { serveStdio, StdioServerTransport } from '@modelcontextprotocol/server/stdio';
import { parseStrictJson } from '../lib/bounded-request-body.ts';
import { createDesktopChatMcpServer, unavailable } from '../packages/mcp/src/desktop-chat-server.ts';
import { desktopIpcRequest } from '../packages/mcp/src/desktop-chat-ipc.ts';
import { CARD_META, CARD_MIME_TYPE, CARD_URI, readDesktopCard } from '../plugins/mediflow-desktop/src/card-resource.mjs';

const card = { uri: CARD_URI, mimeType: CARD_MIME_TYPE, html: readDesktopCard(), meta: CARD_META };
let pending = Buffer.alloc(0);
const input = new Transform({
    transform(chunk, _, done) {
        pending = Buffer.concat([pending, chunk]);
        let end;
        while ((end = pending.indexOf(10)) >= 0) {
            if (end > 96 * 1024) return done(new Error('frame_limit'));
            const bytes = pending.subarray(0, end);
            pending = pending.subarray(end + 1);
            try {
                const line = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
                parseStrictJson(line);
                this.push(line + '\n');
            } catch {
                process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: unavailable } }) + '\n');
            }
        }
        done(pending.length > 96 * 1024 ? new Error('frame_limit') : null);
    },
});
const transport = new StdioServerTransport(input, process.stdout, { maxBufferSize: 128 * 1024 });
const send = transport.send.bind(transport);
transport.send = frame => {
    if ('error' in frame) return send({ jsonrpc: '2.0', id: frame.id, error: { code: frame.error.code, message: unavailable } });
    if (frame.result?.isError) return send({ jsonrpc: '2.0', id: frame.id,
        result: { isError: true, content: [{ type: 'text', text: unavailable }] } });
    return send(frame);
};
const handle = serveStdio(async () => {
    const allowed = await desktopIpcRequest({ tool: 'catalog' }, AbortSignal.timeout(15000)).catch(() => false);
    return createDesktopChatMcpServer(desktopIpcRequest, allowed === true, card);
}, { legacy: 'serve', transport,
    onerror: () => process.stderr.write('MediFlow: richiesta non valida.\n') });
let closed = false;
async function close() {
    if (closed) return;
    closed = true;
    process.stdin.destroy();
    await handle.close();
    if (process.connected) process.disconnect();
}
input.once('error', close);
process.once('disconnect', close);
process.once('SIGINT', close);
process.once('SIGTERM', close);
process.stdin.once('end', close);
process.stdin.pipe(input);
