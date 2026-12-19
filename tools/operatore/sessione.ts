import { z } from 'zod';
import { db } from '@/lib/db';
import {
    checkAuthHealthRequest, installArchiveGenerationTransport, loginWithPinRequest, loginWithVerifierRequest, readUnlockParameters,
} from '@/lib/security/client-auth-api';
import { deriveUnlockMaterial, openUnlockWrapping } from '@/lib/security/unlock-credential';
import { unwrapMasterKeyVersioned } from '@/lib/security/security';
import { confirmAgentUnlock } from '@/lib/security/agent-unlock-confirm';

export class AccessoRifiutato extends Error {
    constructor(readonly codice: string, readonly stato: number) { super(`Accesso rifiutato (${codice || stato}).`); }
}

export class ServerNonRaggiungibile extends Error {
    constructor() { super('MediFlow non risponde su questo indirizzo.'); }
}

const base64 = (valore: string) => Uint8Array.from(atob(valore), carattere => carattere.charCodeAt(0));

async function chiaveResidente(transitoria: CryptoKey): Promise<CryptoKey> {
    const bytes = new Uint8Array(await crypto.subtle.exportKey('raw', transitoria));
    try { return await crypto.subtle.importKey('raw', bytes, 'AES-GCM', false, ['encrypt', 'decrypt']); }
    finally { bytes.fill(0); }
}

export async function accedi(segreto: string, rinnova: boolean) {
    installArchiveGenerationTransport();
    let controllo;
    try { controllo = await checkAuthHealthRequest({ fresh: true }); }
    catch { throw new ServerNonRaggiungibile(); }
    if (!controllo.response.ok || controllo.payload?.status !== 'ok' || controllo.controlState !== 'accepted') throw new ServerNonRaggiungibile();
    if (controllo.payload.isSetup !== true) throw new AccessoRifiutato('ARCHIVIO_NON_CONFIGURATO', 409);
    const unlock = readUnlockParameters(controllo.payload.unlock);
    if (!unlock) throw new AccessoRifiutato('SBLOCCO_SCONOSCIUTO', 409);

    const materiale = unlock.credential === 'passphrase' ? await deriveUnlockMaterial(segreto, base64(unlock.salt)) : null;
    const risposta = materiale ? await loginWithVerifierRequest(materiale.verifier) : await loginWithPinRequest(segreto);
    if (!risposta.response.ok || risposta.controlState !== 'accepted') {
        const codice = z.object({ code: z.string() }).safeParse(risposta.payload).data?.code;
        throw new AccessoRifiutato(codice ?? '', risposta.response.status);
    }
    const dati = z.object({ id: z.string(), role: z.string(), encryptedMasterKey: z.string(), archiveGeneration: z.string(),
        salt: z.union([z.string().transform(base64), z.array(z.number()).transform(values => Uint8Array.from(values))]).optional(),
        agentUnlockTicket: z.string().optional() }).safeParse(risposta.payload).data;
    if (!dati) throw new AccessoRifiutato('RISPOSTA_NON_VALIDA', 502);
    const chiave = materiale
        ? await chiaveResidente(await openUnlockWrapping(dati.encryptedMasterKey, materiale.kek))
        : await unwrapMasterKeyVersioned(dati.encryptedMasterKey, segreto, dati.salt ?? new Uint8Array());
    const agentiRinnovati = rinnova && dati.agentUnlockTicket ? await confirmAgentUnlock({ ticket: dati.agentUnlockTicket }) : null;
    db.setKey(chiave);
    return { utente: { id: dati.id, role: dati.role }, archivio: dati.archiveGeneration, agentiRinnovati };
}

export async function chiudiSessione(): Promise<void> {
    db.setKey(null);
    await fetch('/api/auth/logout', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' }).catch(() => null);
}
