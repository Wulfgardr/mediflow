import { formatCountLabel } from '@/lib/format-count';
import surface from '@/components/record-surface.module.css';
import { PageHeader } from '@/components/ui/page-header';
import { useState, useSyncExternalStore, type ReactNode } from 'react';
import Link from 'next/link';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { useToast } from '@/components/ui/toast-provider';
import { ApiConflictError, db } from '@/lib/db';
import { agentIncomingCountServerSnapshot, agentIncomingCountSnapshot, subscribeAgentIncomingCount } from '@/lib/agent-incoming-count';
import {
  CalendarCheck2,
  CalendarClock,
  CalendarX2,
  ChevronRight,
} from 'lucide-react';

import { ClinicalAgendaBridgePanel, ENTRY_STATE_PILL } from '../cockpit-shared';
import type {
  ClinicalAgendaBridgeClientState,
  Kree8AgendaClientState,
  Kree8DiaryClientState,
  Kree8PatientClientState,
} from '../cockpit-shared';
import { matchesOpenCheckup, type Kree8AgendaRow } from '@/lib/patient-workspace';
import { resolveSemanticSignal, type SemanticSignal } from '@/lib/ui-semantic-signal';
import { ViewState } from '@/components/ui/view-state';
import { tooltipProps } from '@/lib/ui/tooltip';
import agendaStyles from './turno-area.module.css';

const SIGNAL_PILL: Record<SemanticSignal, string> = {
  neutral: surface.pillNeutral,
  success: surface.pillSuccess,
  warning: surface.pillWarning,
  critical: surface.pillCritical,
  plum: surface.pillProposal,
};

const AGENDA_GROUPS = [
  { id: 'overdue', title: 'Scaduti', icon: CalendarX2 },
  { id: 'today', title: 'Oggi', icon: CalendarCheck2 },
  { id: 'upcoming', title: 'Prossimi', icon: CalendarClock },
] as const;

const AGENDA_HEADING_ID = 'turno-agenda-heading';
const UPCOMING_ROWS_ID = 'oggi-prossimi-rows';

function OggiDaDecidere() {
  const incoming = useSyncExternalStore(subscribeAgentIncomingCount, agentIncomingCountSnapshot, agentIncomingCountServerSnapshot);
  if (incoming <= 0) return null;
  return (
    <section className={surface.tray} data-record-tray="da-decidere" aria-labelledby="oggi-da-decidere-heading">
      <h2 id="oggi-da-decidere-heading" className={surface.zoneTitle}>Da decidere</h2>
      <div className={surface.island}>
        <div className={agendaStyles.bannerRow}>
          <span className={agendaStyles.bannerCount}>{formatCountLabel(incoming, 'visita', 'visite')}</span>
          <Link className={agendaStyles.actionLink} href="/da-decidere">Apri Da decidere<ChevronRight size={14} aria-hidden /></Link>
        </div>
      </div>
    </section>
  );
}

function OggiAppuntamenti({
  agendaBridge,
  agendaState,
  onRetry,
}: {
  agendaBridge: ClinicalAgendaBridgeClientState;
  agendaState: Kree8AgendaClientState;
  onRetry: () => void;
}) {
  const pending = agendaState.status === 'idle' || agendaState.status === 'loading';
  const hasSnapshot = agendaState.hasSnapshot ?? agendaState.status === 'ready';
  const groups = AGENDA_GROUPS.map(group => ({
    ...group,
    rows: agendaState.rows.filter(row => row.filterCategory === group.id),
  })).filter(group => group.rows.length > 0);
  const hasUrgent = agendaState.rows.some(row => row.filterCategory === 'overdue' || row.filterCategory === 'today');
  const [upcomingOverride, setUpcomingOverride] = useState<boolean | null>(null);
  const upcomingOpen = upcomingOverride ?? !hasUrgent;
  const confirm = useConfirm();
  const { showToast } = useToast();
  const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode ?? false;
  const [saving, setSaving] = useState<string>();

  const complete = async (row: Kree8AgendaRow) => {
    if (!row.patientId || saving) return;
    setSaving(row.id);
    try {
      const signal = db.getSessionReadSignal();
      const checks = await db.checkups.query({ patientId: row.patientId }).toArray({ signal });
      const current = checks.find(item => matchesOpenCheckup(row, item));
      if (!current) {
        showToast('Controllo cambiato o non disponibile. Aggiorna la schermata.', 'error');
        return;
      }
      const { confirmed } = await confirm({
        title: 'Segnare il controllo come fatto?', confirmLabel: 'Segna come fatto',
        message: <PrivacyBlur>{row.sub} · {row.title} · {current.date.toLocaleString('it-IT')}</PrivacyBlur>,
      });
      if (!confirmed) return;
      await db.checkups.update(row.id, { status: 'completed', version: current.version }, { signal });
      showToast('Controllo segnato come fatto.', 'success');
    } catch (error) {
      showToast(error instanceof ApiConflictError ? 'Controllo modificato. Aggiorna la schermata.' : 'Impossibile confermare il completamento. Aggiorna e verifica il controllo.', 'error');
    } finally {
      setSaving(undefined);
    }
  };

  const showBridge = agendaBridge.status !== 'ready' || Boolean(agendaBridge.data?.enabled);
  const errorDetail = [hasSnapshot ? 'Impossibile aggiornare gli appuntamenti. Sono mostrati gli ultimi letti.' : '',
    agendaState.patientsUnavailable ? 'Impossibile aggiornare i dati dei pazienti per l’agenda.' : ''].filter(Boolean).join(' ');

  return (
    <section className={surface.tray} data-record-tray="appuntamenti" aria-labelledby={AGENDA_HEADING_ID} aria-busy={pending}>
      <h2 id={AGENDA_HEADING_ID} tabIndex={-1} className={surface.zoneTitle}>Appuntamenti</h2>
      {showBridge ? <div className={`${surface.islandProposal} ${agendaStyles.bridge}`}><ClinicalAgendaBridgePanel bridge={agendaBridge} /></div> : null}
      {pending && <ViewState state="loading" title="Caricamento appuntamenti…"
        {...(hasSnapshot ? { detail: 'Aggiornamento in corso. Sono mostrati gli ultimi appuntamenti letti.' } : {})} />}
      {agendaState.status === 'error' && <ViewState state="error" title="Agenda non disponibile."
        {...(errorDetail ? { detail: errorDetail } : {})}
        action={{ label: 'Riprova', onClick: onRetry }} />}
      {groups.map((group) => {
        const Icon = group.icon;
        const collapsible = group.id === 'upcoming';
        const open = !collapsible || upcomingOpen;
        return (
          <section key={group.id} className={surface.island} aria-label={group.title}>
            {collapsible ? (
              <h3 className={agendaStyles.groupToggleHeading}>
                <button
                  type="button"
                  className={agendaStyles.groupToggle}
                  aria-expanded={open}
                  aria-controls={UPCOMING_ROWS_ID}
                  onClick={() => setUpcomingOverride(!open)}
                >
                  <span className={surface.islandIcon} aria-hidden="true"><Icon size={15} /></span>
                  <span>{group.title} <span className={agendaStyles.groupCount}>{group.rows.length}</span></span>
                  <ChevronRight size={15} aria-hidden="true" className={open ? agendaStyles.chevronOpen : agendaStyles.chevron} />
                </button>
              </h3>
            ) : (
              <div className={surface.islandHeader}>
                <span className={surface.islandIcon} aria-hidden="true"><Icon size={15} /></span>
                <h3>{group.title} <span>{group.rows.length}</span></h3>
              </div>
            )}
            <ul {...(collapsible ? { id: UPCOMING_ROWS_ID } : {})} className={agendaStyles.rows} hidden={!open}>
              {group.rows.map(row => {
                const details = <>
                  <span className={agendaStyles.subject}><strong><PrivacyBlur>{row.title}</PrivacyBlur></strong><PrivacyBlur>{row.sub}</PrivacyBlur></span>
                  <span className={SIGNAL_PILL[resolveSemanticSignal(row.pill)]}>{row.pillLabel}</span>
                </>;
                return <li key={row.id} className={agendaStyles.row}>
                  <span className={agendaStyles.time}>{row.dateLabel} {row.time}</span>
                  {row.patientHref ? <Link {...tooltipProps('Apre la scheda del paziente sui controlli')} prefetch={false} className={agendaStyles.details} href={row.patientHref}
                    {...(isPrivacyMode ? { 'aria-label': 'Apri i controlli del paziente' } : {})}>{details}</Link>
                    : <div className={agendaStyles.details}>{details}</div>}
                  {row.id && <button {...tooltipProps('Registra il controllo come eseguito')} type="button" className={agendaStyles.actionLink} disabled={pending || !!saving}
                    aria-label={`Segna come fatto · ${row.dateLabel ?? 'Oggi'} ${row.time}`}
                    onClick={() => void complete(row)}>{saving === row.id ? 'Verifica in corso…' : 'Segna come fatto'}</button>}
                </li>;
              })}
            </ul>
          </section>
        );
      })}
      {agendaState.status === 'ready' && agendaState.rows.length === 0 && <ViewState state="empty" title="Nessun appuntamento in agenda." />}
    </section>
  );
}

function OggiDiarioRecente({
  diaryState,
  onRetry,
}: {
  diaryState: Kree8DiaryClientState;
  onRetry: () => void;
}) {
  const pending = diaryState.status === 'idle' || diaryState.status === 'loading';
  const hasSnapshot = diaryState.hasSnapshot ?? diaryState.status === 'ready';
  const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode ?? false;
  const recent = diaryState.entries.slice(0, 5);
  const errorDetail = [hasSnapshot ? 'Impossibile aggiornare il diario. Sono mostrate le ultime voci lette.' : '',
    diaryState.patientsUnavailable ? 'Impossibile aggiornare i dati dei pazienti per il diario.' : ''].filter(Boolean).join(' ');

  return (
    <section className={surface.tray} data-record-tray="diario-recente" aria-labelledby="oggi-diario-heading" aria-busy={pending}>
      <div className={agendaStyles.zoneHeader}>
        <h2 id="oggi-diario-heading" className={surface.zoneTitle}>Ultime voci del diario</h2>
        <Link prefetch={false} className={agendaStyles.actionLink} href="/?area=diario">Tutto il diario<ChevronRight size={14} aria-hidden /></Link>
      </div>
      {pending && <ViewState state="loading" title="Caricamento diario…"
        {...(hasSnapshot ? { detail: 'Aggiornamento in corso. Sono mostrate le ultime voci lette.' } : {})} />}
      {diaryState.status === 'error' && <ViewState state="error" title="Diario non disponibile."
        {...(errorDetail ? { detail: errorDetail } : {})}
        action={{ label: 'Riprova', onClick: onRetry }} />}
      {recent.length > 0 && (
        <div className={surface.island}>
          <ul className={agendaStyles.rows}>
            {recent.map(entry => (
              <li key={entry.id} className={agendaStyles.diaryRow}>
                <span className={agendaStyles.time}>{entry.dateLabel}</span>
                <Link prefetch={false} className={agendaStyles.details} href={`${entry.patientHref}/modules?voce=${encodeURIComponent(entry.id)}`}
                  {...(isPrivacyMode ? { 'aria-label': 'Apri voce del diario' } : {})}>
                  <span className={agendaStyles.subject}>
                    <strong><PrivacyBlur>{entry.title}</PrivacyBlur></strong>
                    <span><PrivacyBlur>{entry.patientName}</PrivacyBlur> · {entry.typeLabel}</span>
                  </span>
                  {entry.presentation ? <span className={ENTRY_STATE_PILL[entry.presentation.state]}>{entry.presentation.stateLabel}</span> : null}
                </Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      {diaryState.status === 'ready' && recent.length === 0 && <ViewState state="empty" title="Nessuna voce recente nel diario." />}
    </section>
  );
}

function TurnoArea({
  agendaBridge,
  patientState,
  agendaState,
  diaryState,
  onRetry,
  onRetryDiary,
  commandTrigger,
}: {
  agendaBridge: ClinicalAgendaBridgeClientState;
  patientState: Kree8PatientClientState;
  agendaState: Kree8AgendaClientState;
  diaryState: Kree8DiaryClientState;
  onRetry: () => void;
  onRetryDiary: () => void;
  commandTrigger?: ReactNode;
}) {
  const pending = agendaState.status === 'idle' || agendaState.status === 'loading';
  const hasSnapshot = agendaState.hasSnapshot ?? agendaState.status === 'ready';
  const todayVisitCount = agendaState.todayCount ?? agendaState.rows.filter(row => row.filterCategory === 'today').length;

  return (
    <div className={`${surface.page} ${agendaStyles.agenda}`} data-record-page data-testid="agenda-area">
      <PageHeader
        title="Oggi"
        meta={<>
          {hasSnapshot ? formatCountLabel(todayVisitCount, 'appuntamento oggi', 'appuntamenti oggi') : '…'}
          {patientState.status === 'ready' ? ` · ${formatCountLabel(patientState.patients.filter(p => p.list === 'attivi').length, 'paziente in carico', 'pazienti in carico')}` : ''}
        </>}
        actions={<>
          {agendaState.canRefresh && agendaState.status !== 'error' && <button {...tooltipProps('Rilegge gli appuntamenti e il diario')} type="button" className="mf-button-secondary" disabled={pending} onClick={() => { onRetry(); onRetryDiary(); }}>Aggiorna</button>}
          {commandTrigger}
        </>}
      />
      <div className={agendaStyles.stack}>
        <OggiDaDecidere />
        <OggiAppuntamenti agendaBridge={agendaBridge} agendaState={agendaState} onRetry={onRetry} />
        <OggiDiarioRecente diaryState={diaryState} onRetry={onRetryDiary} />
      </div>
    </div>
  );
}

export { TurnoArea };
