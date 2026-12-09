export const READ_PROOF_HEADER = 'x-mediflow-read-proofs';
const ledger = new Map<string, Set<string>>();

export async function sha256Hex(text: string): Promise<string> {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function noteDecryptedEnvelope(id: unknown, envelope: string): Promise<void> {
    if (typeof id === 'string') ledger.set(id, (ledger.get(id) ?? new Set()).add(await sha256Hex(envelope)));
}

export function readProofsFor(pathname: string): string {
    return [...new Set(pathname.split('/').flatMap(segment => [...ledger.get(decodeURIComponent(segment)) ?? []]))].join(' ');
}
