'use client';

import { useEffect, useRef, useState } from 'react';
import { createIntelligentHostBrowserAdapter, IntelligentHostBrowserAdapterError } from '@/lib/security/intelligent-host-browser-adapter';
import { db } from '@/lib/db';
import { subscribeToProfileChatAliases } from '@/lib/profile-chat-alias-browser';
import PrivacyBlur from './privacy-blur';
import workspaceStyles from './kree8/kree8-workspace-shell.module.css';

export function PatientProfileAccessAction({ patientId, ambulatoryId, patientLabel, embedded = false }: Readonly<{ patientId: string; ambulatoryId: string | null; patientLabel: string; embedded?: boolean }>) {
    const [client] = useState(() => createIntelligentHostBrowserAdapter());
    const [projection, setProjection] = useState<'none' | 'notes' | 'profile'>('none');
    const [busy, setBusy] = useState(false), [active, setActive] = useState(false);
    const [message, setMessage] = useState('Scegli quali dati consentire nella sessione dell’assistente collegato.');
    const [aliases, setAliases] = useState<readonly string[]>([]);
    const lifecycle = useRef({ active: true, aliases: new AbortController() });
    useEffect(() => {
        const token = { active: true, aliases: new AbortController() }; lifecycle.current = token;
        client.reset(); setProjection('none'); setBusy(false); setActive(false); setAliases([]);
        setMessage('Senza consenso aggiuntivo, profilo e note non vengono concessi.');
        return () => { token.active = false; token.aliases.abort(); client.reset(); };
    }, [patientId, ambulatoryId, client]);
    const activate = async () => {
        if (!ambulatoryId || busy || active) return;
        const current = lifecycle.current; setBusy(true);
        try {
            await client.initialize();
            if (!current.active) return;
            let ticket: string | undefined;
            if (projection !== 'none') {
                current.aliases = new AbortController();
                ticket = await subscribeToProfileChatAliases(db.getSessionReadSignal(), current.aliases, value => {
                    if (current.active) setAliases(value);
                });
                if (!current.active || current.aliases.signal.aborted) return;
            }
            await client.activate({ patientId, ambulatoryId }, true, projection === 'none' ? undefined : { projection }, ticket);
            if (!current.active) return;
            setActive(true); setMessage(projection === 'none' ? 'Assistente attivo senza accesso aggiuntivo a profilo o note.'
                : projection === 'notes' ? 'Assistente attivo con accesso alle sole note del paziente selezionato.'
                    : 'Assistente attivo con accesso al profilo del paziente selezionato, comprese le note.');
        } catch (error) {
            current.aliases.abort();
            if (!current.active) return;
            setMessage(error instanceof IntelligentHostBrowserAdapterError && error.code === 'session_unavailable'
                ? 'Sblocca MediFlow prima di attivare l’assistente.'
                : 'Attivazione non confermata. Se esiste già una sessione assistente, chiudila e riavviala prima di cambiare accesso.');
        } finally { if (current.active) setBusy(false); }
    };
    const Container = embedded ? 'div' : 'details';
    return <Container className={`${workspaceStyles.headerActionsMenu} print:hidden`} data-testid="patient-profile-access-action">
        {!embedded ? <summary className={`${workspaceStyles.headerActionButton} cursor-pointer min-h-11`}>Accesso assistente</summary> : null}
        <div className={embedded ? "space-y-3 text-sm" : "mf-popover fixed left-2 right-2 top-20 z-40 max-h-[75dvh] overflow-y-auto space-y-3 p-4 text-sm sm:absolute sm:left-auto sm:right-0 sm:top-full sm:mt-2 sm:w-80 sm:max-w-[calc(100vw-1rem)]"}>
            <p>Autorizza una lettura del paziente selezionato. Non consente modifiche né abilita provider IA.</p>
            <label className="mf-field-label">Dati consentiti
                <select className="mf-input w-full mt-1" value={projection} disabled={busy || active}
                    onChange={event => setProjection(event.target.value as 'none' | 'notes' | 'profile')}>
                    <option value="none">Nessun accesso aggiuntivo</option><option value="notes">Solo note</option><option value="profile">Profilo completo e note</option>
                </select>
            </label>
            {projection !== 'none' && <p>La chat collegata può leggere nelle note i nomi di chi non è in anagrafica.</p>}
            <button type="button" className={workspaceStyles.headerPrimaryAction} disabled={busy || active || !ambulatoryId} onClick={() => void activate()}>{busy ? 'Attivazione…' : 'Conferma e attiva assistente'}</button>
            <p role="status">{ambulatoryId ? message : 'Accesso non disponibile: manca l’ambulatorio del paziente.'}</p>
            {aliases.length > 0 ? <section aria-label="Pseudonimi della chat" className="space-y-2">
                <h3 className="font-semibold">Pseudonimi della chat</h3>
                <ul className="break-all">{aliases.map(alias => <li key={alias}><code>{alias}</code></li>)}</ul>
                <a className="underline" href={`/patients/${encodeURIComponent(patientId)}/modules#identita`}>
                    <PrivacyBlur>{patientLabel}</PrivacyBlur> · Apri scheda
                </a>
            </section> : null}
        </div>
    </Container>;
}
