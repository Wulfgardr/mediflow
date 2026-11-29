import { PATIENT_CHAT_ALIAS_PATTERN } from '../packages/patient-profile-contracts/src/query';
import { PROFILE_CHAT_ALIAS_TICKET_HEADER, PROFILE_CHAT_ALIAS_TICKET_PATTERN, PROFILE_PATIENT_PLACEHOLDER_PATTERN } from './profile-chat-alias-protocol';

const patientPlaceholder = new RegExp(`^${PROFILE_PATIENT_PLACEHOLDER_PATTERN.source}$`, 'u');

export async function subscribeToProfileChatAliases(sessionSignal: AbortSignal, controller: AbortController,
    update: (aliases: readonly string[]) => void): Promise<string> {
    const { signal } = controller;
    const abort = () => controller.abort();
    const clear = () => {
        window.removeEventListener('pagehide', abort);
        sessionSignal.removeEventListener('abort', abort);
        update([]);
    };
    signal.addEventListener('abort', clear, { once: true });
    sessionSignal.addEventListener('abort', abort, { once: true });
    window.addEventListener('pagehide', abort, { once: true });

    try {
        if (sessionSignal.aborted) abort();
        const response = await fetch('/api/patient-profile/chat-aliases', {
            method: 'POST', credentials: 'same-origin', cache: 'no-store', signal,
        });
        const ticket = response.headers.get(PROFILE_CHAT_ALIAS_TICKET_HEADER);
        if (!response.ok || !response.body || !ticket || !PROFILE_CHAT_ALIAS_TICKET_PATTERN.test(ticket)) throw new Error('aliases_unavailable');
        signal.throwIfAborted();
        const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
        const aliases = new Set<string>();
        void (async () => {
            let pending = '';
            try {
                while (!signal.aborted) {
                    const chunk = await reader.read();
                    if (chunk.done || signal.aborted) break;
                    const lines = (pending + chunk.value).split('\n');
                    pending = lines.pop() ?? '';
                    for (const line of lines) {
                        if (!line) continue;
                        const values: unknown = JSON.parse(line);
                        if (!Array.isArray(values) || !values.every(value => typeof value === 'string'
                            && (PATIENT_CHAT_ALIAS_PATTERN.test(value) || patientPlaceholder.test(value)))) throw new Error('aliases_unavailable');
                        for (const value of values) aliases.add(value);
                    }
                    update([...aliases]);
                }
            } catch {
            } finally {
                aliases.clear();
                abort();
                await reader.cancel().catch(() => {});
            }
        })();
        return ticket;
    } catch (error) {
        abort();
        throw error;
    }
}
