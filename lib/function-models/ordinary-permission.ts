import { parseOrdinaryBrowserSettings } from './ordinary-browser';

export type PermissionOutcome = 'saved' | 'stale' | 'unconfirmed';

const CHANNEL = 'mediflow.openai-permission.v1';

export function announcePermissionChange(): void {
    const channel = new BroadcastChannel(CHANNEL);
    channel.postMessage(null);
    channel.close();
}

export function onPermissionChange(listener: () => void): () => void {
    const channel = new BroadcastChannel(CHANNEL);
    channel.onmessage = listener;
    return () => channel.close();
}

export async function writeOrdinaryPermission(enabled: boolean, expectedRevision: string, transport: typeof fetch = fetch): Promise<PermissionOutcome> {
    const response = await transport('/api/settings/ai/chatgpt/ordinary/policy', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision, enabled, retention: 'chatgpt_service_terms_apply' }), signal: AbortSignal.timeout(15000),
    });
    const body: unknown = await response.json();
    if (response.ok) return parseOrdinaryBrowserSettings(body).enabled === enabled ? 'saved' : 'unconfirmed';
    return body && typeof body === 'object' && 'code' in body && body.code === 'consent_stale' ? 'stale' : 'unconfirmed';
}
