'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { useState, type FormEvent } from 'react';
import { useConfirmationPin } from '@/components/use-confirmation-pin';
import Image from 'next/image';
import type { NetworkPairedClientSummary } from '@/lib/api/v1/types';
import type { DevicePairingList, DevicePairingOffer } from '@/lib/network-pairing-offer-contract';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import styles from './settings-lume.module.css';

const route = '/api/device-pairing';
const mutationHeaders = () => ({
    'Content-Type': 'application/json',
    'x-mediflow-archive-generation': clientArchiveGeneration(),
});

const offerErrors: Record<string, string> = {
    PIN_DENIED: 'PIN non accettato.',
    LOCAL_ADMIN_REQUIRED: 'Sblocca MediFlow come amministratore su questo computer.',
    NETWORK_MODE_DISABLED: 'Attiva il collegamento di iPhone e iPad per abbinare un dispositivo.',
    PAIRING_ENDPOINT_UNAVAILABLE: 'Il collegamento sicuro in rete non è attivo. Controlla in Stato del sistema.',
    PAIRING_OFFERS_FULL: 'Attendi che scada uno dei codici già aperti, oppure usalo per collegare un dispositivo.',
};

export async function readDevicePairingList(): Promise<DevicePairingList | null> {
    const response = await fetch(route, { cache: 'no-store' });
    if ([401, 403].includes(response.status)) return null;
    const list: DevicePairingList | null = response.ok ? await response.json() : null;
    if (!Array.isArray(list?.clients)) throw new Error('Elenco dei dispositivi non disponibile.');
    return list;
}

export function DevicePairingPanel({ networkEnabled, clients, onPairingsChange }: {
    networkEnabled: boolean;
    clients: NetworkPairedClientSummary[];
    onPairingsChange: (list: DevicePairingList | null) => void;
}) {
    const [confirmingOffer, setConfirmingOffer] = useState(false);
    const [revokeId, setRevokeId] = useState<string | null>(null);
    const [offer, setOffer] = useState<(DevicePairingOffer & { image: string; address: string }) | null>(null);
    const [pending, setPending] = useState(false);
    const [message, setMessage] = useState('');

    const pinEntry = useConfirmationPin();

    async function createOffer(event: FormEvent<HTMLFormElement>) {
        event.preventDefault();
        if (!pinEntry.valid || pending) return;
        const { pin } = pinEntry;
        pinEntry.setPin('');
        setPending(true);
        setMessage('');
        try {
            const response = await fetch(route, {
                method: 'POST', headers: { ...mutationHeaders(), ...pinEntry.headers }, body: JSON.stringify({ pin }),
            });
            if (!response.ok) {
                const failure = await response.json().catch(() => null) as { code?: string } | null;
                setMessage(offerErrors[failure?.code ?? ''] ?? 'Codice di collegamento non disponibile.');
                return;
            }
            const [created, { encodeQR }] = await Promise.all([response.json() as Promise<DevicePairingOffer>, import('qr')]);
            const next = { ...created, image: encodeQR(created.link, 'data-url', { border: 4, scale: 4 }),
                address: new URL(new URL(created.link).searchParams.get('origin') ?? '').hostname };
            setOffer(next);
            setConfirmingOffer(false);
            window.setTimeout(() => setOffer(current => current === next ? null : current),
                Math.max(0, Date.parse(next.expiresAt) - Date.now()));
        } catch {
            setMessage('Codice di collegamento non disponibile.');
        } finally {
            setPending(false);
        }
    }

    async function revoke(clientId: string) {
        setPending(true);
        setMessage('');
        try {
            const response = await fetch(`/api/v1/network/pairing-clients/${encodeURIComponent(clientId)}`, {
                method: 'DELETE', headers: mutationHeaders(),
            });
            if (!response.ok && response.status !== 404) throw new Error('Revocation unconfirmed');
            const list = await readDevicePairingList().catch(() => ({
                clients: clients.filter(client => client.clientId !== clientId),
            }));
            onPairingsChange(list);
            setRevokeId(null);
        } catch {
            setMessage('Scollegamento non confermato. Aggiorna l’elenco e riprova.');
        } finally {
            setPending(false);
        }
    }

    async function refresh() {
        setMessage('');
        setPending(true);
        try {
            onPairingsChange(await readDevicePairingList());
        } catch {
            setMessage('Elenco dei dispositivi non disponibile.');
        } finally {
            setPending(false);
        }
    }

    return (
        <div className="space-y-4">
            {networkEnabled && <div className="space-y-3">
                {!confirmingOffer && !offer && <button {...tooltipProps("Prepara un nuovo abbinamento")} type="button" className="mf-button-secondary" disabled={pending}
                    onClick={() => { setConfirmingOffer(true); setMessage(''); }}>Collega un dispositivo</button>}
                {confirmingOffer && <form className="flex flex-wrap items-end gap-3" onSubmit={event => void createOffer(event)}>
                    <label className="grid gap-1">PIN di conferma
                        <input name="pin" type="password" value={pinEntry.pin} onChange={event => pinEntry.setPin(event.target.value)} required
                            autoComplete="off" className={styles.settingInput} />
                    </label>
                    {pinEntry.error && <p role="alert">{pinEntry.error}</p>}
                    {pinEntry.legacyControl}
                    <button {...tooltipProps("Chiudi senza abbinare")} type="button" className="mf-button-text" disabled={pending}
                        onClick={() => { setConfirmingOffer(false); pinEntry.setPin(''); setMessage(''); }}>Annulla</button>
                    <button {...tooltipProps("Genera il codice di abbinamento")} type="submit" className="mf-button-primary" disabled={pending || !pinEntry.valid}>{pending ? 'Preparazione…' : 'Mostra QR'}</button>
                </form>}
                {offer && <div className="space-y-2">
                    <Image src={offer.image} alt="QR per collegare un dispositivo MediFlow"
                        width={232} height={232} unoptimized className="[image-rendering:pixelated]" />
                    <p>Inquadra il QR con l’iPhone entro cinque minuti.</p>
                    <p>Indirizzo del computer: <span className="lume-code">{offer.address}</span></p>
                    <details>
                        <summary>Impronta del computer</summary>
                        <p className="lume-code">{new URL(offer.link).searchParams.get('fingerprint')?.match(/.{4}/gu)?.join(' ')}</p>
                    </details>
                    <div className="flex flex-wrap gap-2">
                        <button {...tooltipProps("Nascondi il codice di abbinamento")} type="button" className="mf-button-text"
                            onClick={() => { setOffer(null); void refresh(); }}>Chiudi QR</button>
                        <a {...tooltipProps("Continua nell’app sul dispositivo")} className="mf-button-primary" href={offer.link} referrerPolicy="no-referrer">Apri nell’app</a>
                    </div>
                </div>}
            </div>}
            <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-3">
                    <h3 className="font-medium">Dispositivi collegati</h3>
                    <button {...tooltipProps("Rileggi i dispositivi collegati")} type="button" className="mf-button-text" disabled={pending}
                        onClick={() => void refresh()}>Aggiorna elenco</button>
                </div>
                {clients.length === 0 ? <p>Nessun dispositivo collegato.</p> : <ul className="space-y-2">
                    {clients.map(client => <li key={client.clientId} className="flex flex-wrap items-center gap-2">
                        <span>{client.deviceName}</span>
                        <time dateTime={client.pairedAt} className="text-sm">
                            {new Date(client.pairedAt).toLocaleString('it-IT', { dateStyle: 'short', timeStyle: 'short' })}
                        </time>
                        {revokeId === client.clientId ? <>
                            <button {...tooltipProps("Mantieni il dispositivo collegato")} type="button" className="mf-button-text" disabled={pending}
                                onClick={() => setRevokeId(null)}>Annulla</button>
                            <button {...tooltipProps("Conferma la revoca dell’accesso")} type="button" className="mf-button-destructive" disabled={pending}
                                onClick={() => void revoke(client.clientId)}>{pending ? 'Scollegamento…' : 'Conferma scollegamento'}</button>
                        </> : <button {...tooltipProps("Controlla il dispositivo da scollegare")} type="button" className="mf-button-text" disabled={pending}
                            aria-label={`Scollega ${client.deviceName}`}
                            onClick={() => { setMessage(''); setRevokeId(client.clientId); }}>Scollega</button>}
                    </li>)}
                </ul>}
            </div>
            {message && <p role="status">{message}</p>}
        </div>
    );
}
