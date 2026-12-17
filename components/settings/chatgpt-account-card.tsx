'use client';
import { tooltipProps } from '@/lib/ui/tooltip';
import Image from 'next/image';
import Link from 'next/link';
import { useEffect, useId, useState } from 'react';
import { createAccountBrowser, type AccountBrowserView } from '@/lib/chatgpt-account/account-browser';
import { accountNotices, presentAccount } from '@/lib/chatgpt-account/account-presentation';
import type { AccountAction, AccountLimitWindow, AccountOperation } from '@/lib/chatgpt-account/account-contract';
import { SETTINGS_CARD_CLASS, SETTINGS_PRIMARY_BUTTON_CLASS, SETTINGS_SECONDARY_BUTTON_CLASS } from './settings-ui';
import styles from './chatgpt-account-card.module.css';

function Quota({ window, title }: { window: AccountLimitWindow | null; title: string }) {
    if (!window) return <p>{title}: dato non disponibile.</p>;
    return <div className={styles.quota}>
        <p><strong>{title}</strong> · {Math.round(window.usedPercent)}% utilizzato</p>
        <progress max={100} value={Math.min(window.usedPercent, 100)} aria-label={`${title}: utilizzo`} />
        {window.windowDurationMins !== null && <p className={styles.hint}>Periodo di {window.windowDurationMins >= 60 ? `${window.windowDurationMins / 60} ore` : `${window.windowDurationMins} minuti`}</p>}
        {window.resetsAt !== null && <p className={styles.hint}>Rinnovo del limite: {new Date(window.resetsAt * 1000).toLocaleString('it-IT')}</p>}
    </div>;
}
function ObservationTime({ value }: { value: number }) {
    return <span>Ultima lettura: <time dateTime={new Date(value).toISOString()}>{new Date(value).toLocaleTimeString('it-IT')}</time>.</span>;
}
export function ChatGptAccountCard({ active, primary = true }: { active: boolean; primary?: boolean }) {
    const [client] = useState(() => createAccountBrowser());
    const [view, setView] = useState<AccountBrowserView>(client.snapshot);
    const id = useId();
    const presentation = presentAccount(view, active);
    useEffect(() => {
        const unsubscribe = client.subscribe(() => setView(client.snapshot()));
        client.setActive(active);
        if (active) void client.run('status');
        const hide = () => client.setActive(false);
        const show = (event: PageTransitionEvent) => {
            if (event.persisted && active) { client.setActive(true); void client.run('status'); }
        };
        window.addEventListener('pagehide', hide);
        window.addEventListener('pageshow', show);
        return () => { unsubscribe(); client.setActive(false); window.removeEventListener('pagehide', hide); window.removeEventListener('pageshow', show); };
    }, [active, client]);
    useEffect(() => {
        if (presentation.pollDelay === null) return;
        const timer = setTimeout(() => { void client.run('status'); }, presentation.pollDelay);
        return () => clearTimeout(timer);
    }, [client, presentation.pollDelay, view]);
    const locked = presentation.locked;
    const status = locked ? null : view.status;
    const busy = view.busy !== null;
    const officialLoginUrl = status?.state === 'awaiting_login' ? view.authUrl : null;
    const connectActionClass = primary ? SETTINGS_PRIMARY_BUTTON_CLASS : SETTINGS_SECONDARY_BUTTON_CLASS;
    const allowed = (action: AccountAction) => !locked && (!view.error || ['cancel_login', 'logout'].includes(action)) && status?.actions.includes(action);
    const run = (operation: AccountOperation | 'status') => { void client.run(operation); };
    return <section id="chatgpt-account" className={`${SETTINGS_CARD_CLASS} ${styles.card}`} aria-labelledby={`${id}-title`} data-testid="chatgpt-account-panel">
        <header className={styles.header}>
            <div className={styles.identity}>
                <Image className={styles.logo} src="/brand/openai/chatgpt-mark.png" alt="Logo OpenAI" width={40} height={40} unoptimized />
                <div><h3 id={`${id}-title`}>ChatGPT · OpenAI</h3><p>Servizio esterno · account personale</p></div>
            </div>
            <span className={styles.status} role="status" data-testid="chatgpt-account-state">{presentation.accountLabel}</span>
        </header>
        <div className={styles.boundary} aria-label="Account, prova e uso nelle funzioni">
            <strong data-testid="chatgpt-execution-state">{presentation.executionLabel}</strong>
            <p>Qui gestisci l’accesso e consulti modelli e utilizzo dell’account. Questa scheda non invia dati del paziente e non avvia elaborazioni.</p>
            <p><strong>Prova dimostrativa.</strong> È un percorso separato, solo con dati demo. Una prova riuscita non autorizza l’uso clinico.</p>
            <p><strong>Funzioni ordinarie.</strong> Quadro paziente, Importazione assistita e Sintesi dei documenti prevedono un percorso OpenAI separato, solo su scelta esplicita. Quando i controlli lo consentono, ogni invio richiede il controllo e l’oscuramento dei dati identificativi e il tuo consenso sul contenuto esatto da trasmettere a OpenAI; ogni risultato richiede revisione. La revisione del trattamento non è disponibile in questa versione.</p>
            <p>Il collegamento qui mostrato non verifica la disponibilità di quel percorso né della sessione che esegue la richiesta.</p>
            <p><strong>Dati sanitari reali.</strong> Collegare l’account, avere un piano a pagamento o superare la demo non autorizza a usarli. Restano necessarie le verifiche tecniche e le autorizzazioni previste per l’uso clinico; questa scheda non le concede.</p>
        </div>
        <div className={styles.actions}>
            <Link href="/settings/ai/chatgpt" prefetch={false} {...tooltipProps("Apri la prova con dati dimostrativi")} className="mf-button-text">Apri prova OpenAI · solo dati demo</Link>
        </div>
        {locked ? <p>Sblocca MediFlow per gestire il collegamento.</p> : <>
            {status?.notice && <p role="status">{accountNotices[status.notice]}</p>}
            {presentation.planLabel && <p>Piano restituito dal servizio: <strong>{presentation.planLabel}</strong>. Non attesta la disponibilità di una funzione.</p>}
            {view.error && <p role="alert" className={styles.error}>{view.error}</p>}
            {status?.state === 'awaiting_login' && <p>Completa l’accesso ufficiale sul computer che ospita MediFlow, poi torna qui. Se il link non è più visibile, annulla e avvia un nuovo accesso.</p>}
            {status?.state === 'verifying' && <p>Accesso ricevuto. Verifica il collegamento per completare.</p>}
            <div className={styles.actions}>
                {allowed('connect') && <button {...tooltipProps("Avvia il collegamento a OpenAI")} type="button" className={connectActionClass} disabled={busy} onClick={() => run('login/start')}>Collega ChatGPT</button>}
                {officialLoginUrl && <a {...tooltipProps("Continua l’accesso sul sito di OpenAI")} className={connectActionClass} href={officialLoginUrl} target="_blank" rel="noopener noreferrer" referrerPolicy="no-referrer">Apri accesso ufficiale</a>}
                {allowed('complete_login') && <button {...tooltipProps("Controlla se il collegamento è riuscito")} type="button" className={officialLoginUrl ? SETTINGS_SECONDARY_BUTTON_CLASS : connectActionClass} disabled={busy} onClick={() => run('login/complete')}>Verifica accesso</button>}
                {(allowed('cancel_login') || view.busy === 'login/start') && <button {...tooltipProps("Interrompi la procedura di accesso")} type="button" className="mf-button-text" disabled={view.busy === 'login/cancel'} onClick={() => run('login/cancel')}>Annulla accesso</button>}
                {allowed('logout') && <button {...tooltipProps("Rimuovi il collegamento a OpenAI")} type="button" className="mf-button-text" disabled={view.busy === 'logout'} onClick={() => run('logout')}>Scollega ChatGPT</button>}
                <button {...tooltipProps("Verifica il collegamento attuale")} type="button" className="mf-button-text" disabled={busy} onClick={() => run('status')}>Rileggi stato</button>
            </div>
            {busy && !presentation.operation && view.busy !== 'status' && <p role="status">Lettura in corso…</p>}
            {presentation.showDetails && <details className={styles.disclosure}>
                <summary>Modelli e utilizzo dell’account</summary>
                <div className={styles.detailBody}>
                    <p className={styles.hint}>Questo elenco descrive i modelli dell’account. Qui non scegli il modello delle funzioni e non avvii proposte.</p>
                    <p className={styles.hint}>Modelli e utilizzo si leggono solo su richiesta e vengono nascosti dopo un minuto o quando lo stato cambia. «Rileggi stato» controlla lo stato locale, non aggiorna questi dati.</p>
                    <div className={styles.actions}>
                        {allowed('read_models') && <button {...tooltipProps("Aggiorna i modelli disponibili")} type="button" className={SETTINGS_SECONDARY_BUTTON_CLASS} disabled={busy} onClick={() => run('models')}>{view.modelsObservedAt === null ? 'Mostra modelli' : 'Rileggi modelli'}</button>}
                        {allowed('read_rate_limits') && <button {...tooltipProps("Verifica la quota residua")} type="button" className="mf-button-text" disabled={busy} onClick={() => run('rate-limits')}>Controlla utilizzo</button>}
                        {allowed('refresh_account') && <button {...tooltipProps("Rileggi le informazioni dell’account")} type="button" className="mf-button-text" disabled={busy} onClick={() => run('read')}>Aggiorna account</button>}
                    </div>
                    <div data-testid="chatgpt-catalog">
                        <h4>Modelli dell’account · sola consultazione</h4>
                        {view.modelsObservedAt !== null && <p className={styles.hint}><ObservationTime value={view.modelsObservedAt} /></p>}
                        {view.busy === 'models' ? <p role="status">Lettura catalogo…</p>
                            : view.models !== null ? view.models.length ? <ul className={styles.catalog}>{view.models.map((model, index) => <li key={`${model.id}-${index}`}>{model.model}{model.isDefault ? ' · predefinito dell’account, non di MediFlow' : ''}</li>)}</ul>
                                : <p>Nessun modello restituito dal servizio.</p>
                            : <p role="status">{view.modelsObservedAt === null ? 'Catalogo non ancora letto.' : 'Catalogo da rileggere: i valori precedenti non sono più mostrati.'}</p>}
                    </div>
                    <div data-testid="chatgpt-limits">
                        <h4>Utilizzo dell’account</h4>
                        <p className={styles.hint}>Limiti di utilizzo comunicati dal servizio collegato: non sono credito per altri servizi OpenAI e non garantiscono che una funzione possa essere eseguita. Un dato assente non significa utilizzo zero.</p>
                        {view.limitsObservedAt !== null && <p className={styles.hint}><ObservationTime value={view.limitsObservedAt} /></p>}
                        {view.busy === 'rate-limits' ? <p role="status">Lettura utilizzo…</p>
                            : view.limits ? <div className={styles.quotas}><Quota title="Limite principale" window={view.limits.primary} /><Quota title="Limite aggiuntivo" window={view.limits.secondary} /></div>
                                : <p role="status">{view.limitsObservedAt === null ? 'Utilizzo non ancora letto.' : 'Utilizzo da rileggere: i valori precedenti non sono più mostrati.'}</p>}
                    </div>
                </div>
            </details>}
            {allowed('configure_host') && <details className={styles.disclosure}><summary>Come predisporre il collegamento</summary><div className={styles.detailBody}><p>Il componente account deve essere predisposto dall’operatore sul computer che ospita MediFlow. Dopo la configurazione, rileggi lo stato. Il login si completa sullo stesso computer; questa scheda non installa componenti né recupera credenziali esistenti.</p></div></details>}
        </>}
        <details className={styles.disclosure}>
            <summary>Dettagli per l’assistenza</summary>
            <div className={styles.detailBody}>
                <p>Questa scheda usa il servizio account informativo. I percorsi di esecuzione hanno verifiche e sessioni proprie; il collegamento account non ne attesta lo stato.</p>
                <p className={styles.hint}>Riferimento tecnico: ADR 0134. Il contratto account conserva <code>inferenceEnabled: false</code> e <code>executionBlock: data_boundary_unqualified</code>; non è un verdetto globale sul percorso ordinario.</p>
                <p className={styles.hint}>L’utilizzo mostrato riguarda le finestre del servizio Codex, non il credito API.</p>
            </div>
        </details>
    </section>;
}
