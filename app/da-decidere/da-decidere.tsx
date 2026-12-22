'use client';

import { Activity, useState, useSyncExternalStore } from 'react';
import Link from 'next/link';
import { usePrivacy } from '@/components/privacy-provider';
import { useSecurity } from '@/components/security-provider';
import { DossierFolderReview } from '@/components/dossier-import-panel';
import { agentIncomingSnapshot, agentIncomingServerSnapshot, subscribeAgentIncoming, refreshAgentIncoming, applyAllReadyAgentVisits } from '@/lib/agent-incoming';
import { agentVisitAwaitsReview } from '@/lib/agent-visit-review';
import { clientArchiveGeneration } from '@/lib/security/client-auth-api';
import surface from '@/components/record-surface.module.css';
import { PageHeader } from '@/components/ui/page-header';
import { VisitQueue } from './visit-queue';
import { DaySession } from './day-session';
import css from './da-decidere.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

export type DaDecidereView = 'visite' | 'documenti' | 'seduta';

function Filters({ view, visits }: { view: DaDecidereView; visits: number }) {
    return <div className={css.filterRow}><nav className={surface.segmented} aria-label="Filtri">
        <Link {...tooltipProps('Visite arrivate dagli agenti da confermare')} href="/da-decidere" aria-current={view === 'visite' ? 'page' : undefined}>Visite{visits ? <span>{visits}</span> : null}</Link>
        <Link {...tooltipProps('Documenti da collegare o rivedere')} href="/da-decidere?vista=documenti" aria-current={view === 'documenti' ? 'page' : undefined}>Documenti</Link>
        <Link {...tooltipProps('Dettati della giornata da collegare alle schede')} href="/da-decidere?vista=seduta" aria-current={view === 'seduta' ? 'page' : undefined}>Seduta del giorno</Link>
    </nav>{view === 'visite' ? <Link {...tooltipProps('Apre le impostazioni degli agenti che inviano le visite')} href="/settings/agenti" className="mf-button-text">Agenti</Link> : null}</div>;
}

function UnlockedDaDecidere({ view, patientId, userId }: { view: DaDecidereView; patientId: string | null; userId: string }) {
    const { isPrivacyMode } = usePrivacy();
    const snapshot = useSyncExternalStore(subscribeAgentIncoming, agentIncomingSnapshot, agentIncomingServerSnapshot);
    const { visits, unreadableVisits, busy, refreshing, error, batch } = snapshot;
    const labels = useState<Record<string, string>>({});
    const applicable = visits.filter(visit => agentVisitAwaitsReview(visit));
    const total = visits.length + unreadableVisits.length;
    const archive = clientArchiveGeneration();
    const meta = view === 'visite' && total > applicable.length ? `${total - applicable.length} da verificare` : null;
    return <main className={`${surface.page} ${css.page}`} data-record-page>
        <PageHeader
            title={view === 'seduta' ? 'Seduta del giorno' : 'Da decidere'}
            meta={meta}
            actions={view === 'visite' && !isPrivacyMode ? <>
                <button {...tooltipProps('Controlla se sono arrivate nuove visite')} type="button" className="mf-button-secondary" disabled={busy || refreshing} onClick={() => { void refreshAgentIncoming(); }}>Aggiorna</button>
                {applicable.length > 0 ? <button {...tooltipProps('Scrive in cartella tutte le visite già pronte')} type="button" className="mf-button-secondary" disabled={busy} onClick={() => { void applyAllReadyAgentVisits(labels[0]); }}>
                    {applicable.length === 1 ? 'Applica la visita pronta' : `Applica le ${applicable.length} visite pronte`}
                </button> : null}
            </> : null}
        />
        <Filters view={view} visits={total} />
        {view === 'visite' ? <>{isPrivacyMode && <p role="status">Visite nascoste. Disattiva la modalità privacy per mostrarle.</p>}<Activity mode={isPrivacyMode ? 'hidden' : 'visible'}>
            <div role="status" aria-atomic="true">
                {batch?.result ? <div className={surface.island}>
                    <p>{batch.result.applied} {batch.result.applied === 1 ? 'applicata' : 'applicate'}, {batch.result.remaining} {batch.result.remaining === 1 ? 'resta' : 'restano'}</p>
                    {batch.result.reasons.length > 0 && <ul>
                        {batch.result.reasons.map(({ message, count }) => <li key={message}>{count} · {message}</li>)}
                    </ul>}
                </div> : batch && <div className={surface.island}>
                    <p id="avanzamento-visite">Applicazione in corso. {batch.processed} su {batch.total}</p>
                    <progress aria-labelledby="avanzamento-visite" value={batch.processed} max={batch.total} />
                </div>}
            </div>
            {error && <p role="alert" className={css.alert}>{error}</p>}
            <VisitQueue {...snapshot} labelState={labels} />
        </Activity></> : view === 'seduta' ? <DaySession key={JSON.stringify([archive, userId])} scope={{ archive, user: userId }} />
            : <DossierFolderReview initialPatientId={patientId} />}
    </main>;
}

export function DaDecidere({ view, patientId }: { view: DaDecidereView; patientId: string | null }) {
    const { isLocked, user } = useSecurity();
    return isLocked || !user ? null : <UnlockedDaDecidere view={view} patientId={patientId} userId={user.id} />;
}
