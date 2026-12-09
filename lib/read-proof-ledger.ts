export const READ_PROOF_HEADER = 'x-mediflow-read-proofs';
const ledger = new Map<string, Map<string, string>>();
let generation = 0;

export async function sha256Hex(text: string): Promise<string> {
    const hash = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(hash), byte => byte.toString(16).padStart(2, '0')).join('');
}

export async function noteDecryptedEnvelope(id: unknown, field: string, envelope: string): Promise<void> {
    const noted = generation, digest = await sha256Hex(envelope);
    if (typeof id === 'string' && noted === generation) ledger.set(id, (ledger.get(id) ?? new Map()).set(field, digest));
}

export function readProofsFor(pathname: string): string {
    return [...new Set(pathname.split('/').flatMap(segment => [...ledger.get(decodeURIComponent(segment))?.values() ?? []]))].join(' ');
}

export function clearReadProofLedger(): void {
    generation += 1;
    ledger.clear();
}
