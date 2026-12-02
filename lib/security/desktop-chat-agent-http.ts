import { z } from 'zod';
import { alias, desktopCommand, recipient } from '../../packages/aip/src/desktop-chat-channel';
import { readBoundedJsonBody } from '../bounded-request-body';

export const desktopFrame = z.strictObject({ host: recipient, channel: alias, command: desktopCommand });
export const desktopDenied = () => Response.json({ code: 'desktop_chat_unavailable' }, { status: 403, headers: { 'Cache-Control': 'no-store' } });
export async function desktopBody(request: Request) {
    const value = await readBoundedJsonBody(request, 96 * 1024, 'strict', { signal: request.signal, deadline: performance.now() + 3000, sensitive: true });
    if (!value.ok) throw new Error('invalid_request');
    return value.value;
}
