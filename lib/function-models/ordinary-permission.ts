import { parseOrdinaryBrowserSettings } from './ordinary-browser';

export type PermissionOutcome = 'saved' | 'stale' | 'unconfirmed';

export async function writeOrdinaryPermission(enabled: boolean, expectedRevision: string, transport: typeof fetch = fetch): Promise<PermissionOutcome> {
    const response = await transport('/api/settings/ai/chatgpt/ordinary/policy', {
        method: 'POST', credentials: 'same-origin', cache: 'no-store', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ expectedRevision, enabled, retention: 'chatgpt_service_terms_apply' }), signal: AbortSignal.timeout(15000),
    });
    const body: unknown = await response.json();
    if (response.ok) return parseOrdinaryBrowserSettings(body).enabled === enabled ? 'saved' : 'unconfirmed';
    return body && typeof body === 'object' && 'code' in body && body.code === 'consent_stale' ? 'stale' : 'unconfirmed';
}
