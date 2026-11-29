import 'server-only';

import { randomBytes } from 'node:crypto';
import { PATIENT_CHAT_ALIAS_PATTERN, type ProfileResult } from '../../packages/patient-profile-contracts/src/query';
import {
    mintResourcePort,
    registerPrivateResource,
    releaseResourcePort,
    unregisterPrivateResource,
    type WebSessionProjection,
} from './web-auth-lifecycle-owner-adapter';

import { PROFILE_CHAT_ALIAS_TICKET_HEADER, PROFILE_PATIENT_PLACEHOLDER_PATTERN } from '../profile-chat-alias-protocol';

type Channel = {
    sessionId: string;
    claim(expiresAt: number): void;
    publish(result: ProfileResult): void;
    close(): void;
};

const runtime = globalThis as typeof globalThis & { mediflowPendingProfileAliasChannels?: Map<string, Channel> };
const pending = runtime.mediflowPendingProfileAliasChannels ??= new Map<string, Channel>();

export function openProfileChatAliasChannel(session: WebSessionProjection, signal: AbortSignal): Response {
    const deny = () => new Response(null, { status: 409, headers: { 'Cache-Control': 'no-store' } });
    if (signal.aborted || pending.size >= 16) return deny();
    const port = mintResourcePort(session);
    if (!port) return deny();

    const ticket = randomBytes(32).toString('hex');
    const encoder = new TextEncoder();
    let controller: ReadableStreamDefaultController<Uint8Array>;
    let active = true;
    const close = (retired = false) => {
        if (!active) return;
        active = false;
        pending.delete(ticket);
        clearTimeout(timer);
        signal.removeEventListener('abort', abort);
        if (!retired) {
            if (registration) unregisterPrivateResource(port, registration);
            releaseResourcePort(port);
        }
        try { controller.close(); } catch {}
    };
    const abort = () => close();
    let timer = setTimeout(abort, 30_000);
    timer.unref();
    const stream = new ReadableStream<Uint8Array>({
        start(value) {
            controller = value;
            value.enqueue(encoder.encode('\n'));
        },
        cancel: abort,
    }, { highWaterMark: 32 });
    const registration = registerPrivateResource(port, () => close(true));
    if (!registration) {
        close();
        return deny();
    }
    signal.addEventListener('abort', abort, { once: true });
    pending.set(ticket, {
        sessionId: session.id,
        claim(expiresAt) {
            clearTimeout(timer);
            timer = setTimeout(abort, Math.max(0, expiresAt - Date.now()));
            timer.unref();
        },
        publish(result) {
            if (!active || !result.patientAlias || !PATIENT_CHAT_ALIAS_PATTERN.test(result.patientAlias)) return;
            if ((controller.desiredSize ?? 0) <= 0) {
                close();
                return;
            }
            const references = new Set([result.patientAlias]);
            for (const value of Object.values(result.profile)) {
                if (typeof value === 'string') {
                    for (const match of value.matchAll(PROFILE_PATIENT_PLACEHOLDER_PATTERN)) references.add(match[0]);
                }
            }
            try { controller.enqueue(encoder.encode(JSON.stringify([...references]) + '\n')); } catch { close(); }
        },
        close: abort,
    });
    return new Response(stream, { headers: {
        'Cache-Control': 'no-store, no-transform',
        'Content-Type': 'application/x-ndjson',
        [PROFILE_CHAT_ALIAS_TICKET_HEADER]: ticket,
    } });
}

export function claimProfileChatAliasChannel(ticket: string, sessionId: string, expiresAt: number): Channel | null {
    const channel = pending.get(ticket);
    if (!channel || channel.sessionId !== sessionId) return null;
    pending.delete(ticket);
    channel.claim(expiresAt);
    return channel;
}
