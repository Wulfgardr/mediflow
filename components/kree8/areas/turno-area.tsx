import { formatCountLabel } from '@/lib/format-count';
import surface from '@/components/record-surface.module.css';
import { PageHeader } from '@/components/ui/page-header';
import { useMemo, useState, useSyncExternalStore, type ReactNode } from 'react';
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

import {
  ClinicalAgendaBridgePanel,
  STATUS_FILTERS,
} from '../cockpit-shared';
import type {
  AreaId,
  ClinicalAgendaBridgeClientState,
  Kree8AgendaClientState,
  Kree8DecisionCard,
  Kree8PatientClientState,
  StatusFilter,
} from '../cockpit-shared';
import { matchesOpenCheckup, type Kree8AgendaRow } from '@/lib/patient-workspace';
import { agendaFilterMatches, resolveSemanticSignal, type SemanticSignal } from '@/lib/ui-semantic-signal';
import { ViewState } from '@/components/ui/view-state';
import agendaStyles from './turno-area.module.css';

const SIGNAL_PILL: Record<SemanticSignal, string> = {
  neutral: surface.pillNeutral,
  success: surface.pillSuccess,
  warning: surface.pillWarning,
  critical: surface.pillCritical,
  plum: surface.pillProposal,
};
const AI_QUEUE: Kree8DecisionCard[] = [
  {
    title: 'Follow-up suggerito',
    body:
      'Paziente AB-2026-014 · ultima visita 14 mesi fa, profilo cronicità incompleto.',
    pill: 'IA',
    pillVariant: 'plum',
    action: 'Apri quadro',
    target: 'scheda',
    patientId: 'p1',
  },
  {
    title: 'Codifica mancante',
    body:
      '2 documenti in coda con diagnosi senza ICD. Suggerimento automatico disponibile.',
    pill: 'In coda',
    pillVariant: 'warning',
    action: 'Apri documenti',
    target: 'revisione',
  },
  {
    title: 'Esenzione in scadenza',
    body:
      'Codice 031 su paziente CD-2026-088 · scade tra 27 giorni. Predisporre rinnovo.',
    pill: 'Attenzione',
    pillVariant: 'warning',
    action: 'Apri paziente',
    target: 'incarico',
    patientId: 'p2',
  },
];

const AGENDA_HEADING_ID = 'turno-agenda-heading';

function TurnoArea({
  filter,
  setFilter,
  agendaBridge,
  patientState,
  agendaState,
  isReview,
  onSelectPatient,
  onOpenArea,
  onRetry,
  commandTrigger,
}: {
  filter: StatusFilter;
  setFilter: (filter: StatusFilter) => void;
  agendaBridge: ClinicalAgendaBridgeClientState;
  patientState: Kree8PatientClientState;
  agendaState: Kree8AgendaClientState;
  isReview: boolean;
  onSelectPatient: (patientId: string) => void;
  onOpenArea: (area: AreaId) => void;
  onRetry: () => void;
  commandTrigger?: ReactNode;
}) {
  const visibleAgenda = useMemo(() => agendaState.rows.filter(
    (row) => agendaFilterMatches(filter, row.filterCategory),
  ), [agendaState.rows, filter]);
  const pending = agendaState.status === 'idle' || agendaState.status === 'loading';
  const hasSnapshot = agendaState.hasSnapshot ?? agendaState.status === 'ready';
  const groups = STATUS_FILTERS.slice(1).map(({ id, label }) => ({
    title: label, rows: visibleAgenda.filter(row => row.filterCategory === id),
  })).filter(group => group.rows.length);
  const overdue = agendaState.rows.filter(row => row.filterCategory === 'overdue').length;
  const todayVisitCount = agendaState.todayCount ?? agendaState.rows.filter(row => row.filterCategory === 'today').length;
  const incoming = useSyncExternalStore(subscribeAgentIncomingCount, agentIncomingCountSnapshot, agentIncomingCountServerSnapshot);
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
        showToast('Controllo cambiato o non disponibile. Aggiorna l’agenda.', 'error');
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
      showToast(error instanceof ApiConflictError ? 'Controllo modificato. Aggiorna l’agenda.' : 'Impossibile confermare il completamento. Aggiorna l’agenda e verifica il controllo.', 'error');
    } finally {
      setSaving(undefined);
    }
  };

  const showBridge = agendaBridge.status !== 'ready' || Boolean(agendaBridge.data?.enabled);

  return (
    <div className={`${surface.page} ${agendaStyles.agenda}`} data-record-page data-testid="agenda-area">
      <PageHeader
        title="Agenda"
        meta={<>
          {hasSnapshot ? formatCountLabel(todayVisitCount, 'appuntamento oggi', 'appuntamenti oggi') : '…'}
          {patientState.status === 'ready' ? ` · ${formatCountLabel(patientState.patients.filter(p => p.list === 'attivi').length, 'paziente in carico', 'pazienti in carico')}` : ''}
        </>}
        actions={<>
          {!isReview && agendaState.canRefresh && agendaState.status !== 'error' && <button type="button" className="mf-button-secondary" disabled={pending} onClick={onRetry}>Aggiorna</button>}
          {commandTrigger}
        </>}
      />
      <div className={surface.segmented} role="group" aria-label="Filtri agenda">{STATUS_FILTERS.map(item => <button key={item.id} type="button" aria-pressed={filter === item.id} onClick={() => setFilter(item.id)}>{item.label}</button>)}</div>
      <div className={agendaStyles.trays}>
        <section className={surface.tray} data-record-tray="appuntamenti" aria-labelledby={AGENDA_HEADING_ID} aria-busy={pending}>
          <h2 id={AGENDA_HEADING_ID} tabIndex={-1} className={surface.zoneTitle}>Appuntamenti</h2>
          {showBridge ? <div className={`${surface.islandProposal} ${agendaStyles.bridge}`}><ClinicalAgendaBridgePanel bridge={agendaBridge} /></div> : null}
          {pending && <ViewState state="loading" title="Caricamento appuntamenti…"
            detail={hasSnapshot ? 'Aggiornamento dell’agenda in corso. Sono mostrati gli ultimi appuntamenti letti.' : undefined} />}
          {agendaState.status === 'error' && <ViewState state="error" title="Agenda non disponibile."
            detail={[hasSnapshot ? 'Impossibile aggiornare l’agenda. Sono mostrati gli ultimi appuntamenti letti.' : '',
              agendaState.patientsUnavailable ? 'Impossibile aggiornare i dati dei pazienti per l’agenda.' : ''].filter(Boolean).join(' ') || undefined}
            action={{ label: 'Riprova', onClick: onRetry }} />}
          {groups.map((group) => (
            <section key={group.title} className={surface.island} aria-label={group.title}>
              <div className={surface.islandHeader}>
                <span className={surface.islandIcon} aria-hidden="true">{group.title === 'Scaduti' ? <CalendarX2 size={15} /> : group.title === 'Oggi' ? <CalendarCheck2 size={15} /> : <CalendarClock size={15} />}</span>
                <h3>{group.title} <span>{group.rows.length}</span></h3>
              </div>
              <ul className={agendaStyles.rows}>
                {group.rows.map(row => {
                  const details = <>
                    <span className={agendaStyles.subject}><strong><PrivacyBlur>{row.title}</PrivacyBlur></strong><PrivacyBlur>{row.sub}</PrivacyBlur></span>
                    <span className={SIGNAL_PILL[resolveSemanticSignal(row.pill)]}>{row.pillLabel}</span>
                  </>;
                  return <li key={row.id} className={agendaStyles.row}>
                    <span className={agendaStyles.time}>{row.dateLabel} {row.time}</span>
                    {row.patientHref ? <Link prefetch={false} className={agendaStyles.details} href={row.patientHref}
                      aria-label={isPrivacyMode ? 'Apri i controlli del paziente' : undefined}>{details}</Link>
                      : <div className={agendaStyles.details}>{details}</div>}
                    {!isReview && row.id && <button type="button" className={agendaStyles.actionLink} disabled={pending || !!saving}
                      aria-label={`Segna come fatto · ${row.dateLabel ?? 'Oggi'} ${row.time}`}
                      onClick={() => complete(row)}>{saving === row.id ? 'Verifica in corso…' : 'Segna come fatto'}</button>}
                  </li>;
                })}
              </ul>
            </section>
          ))}
          {agendaState.status === 'ready' && visibleAgenda.length === 0 && <ViewState state="empty"
            title={filter === 'all' ? 'Nessun appuntamento in agenda.' : 'Nessun appuntamento con questo filtro.'} />}
        </section>
        {(isReview || overdue > 0 || incoming > 0) && <section className={surface.tray} data-record-tray="da-fare" aria-labelledby="turno-da-fare-heading">
          <h2 id="turno-da-fare-heading" className={surface.zoneTitle}>{isReview ? 'Documenti da revisionare' : 'Da riprendere'}</h2>
          <div className={surface.island}>
            <ul className={agendaStyles.actions}>
              {!isReview && overdue > 0 && <li className={agendaStyles.actionRow}>
                <button type="button" className={agendaStyles.actionLink} aria-controls={AGENDA_HEADING_ID}
                  onClick={() => { setFilter('overdue'); document.getElementById(AGENDA_HEADING_ID)?.focus(); }}>
                  {formatCountLabel(overdue, 'controllo scaduto', 'controlli scaduti')}<ChevronRight size={14} aria-hidden />
                </button>
              </li>}
              {!isReview && incoming > 0 && <li className={agendaStyles.actionRow}>
                <Link className={agendaStyles.actionLink} href="/da-decidere">Da decidere · {formatCountLabel(incoming, 'visita', 'visite')}<ChevronRight size={14} aria-hidden /></Link>
              </li>}
              {isReview && AI_QUEUE.map((card) => <li key={card.title} className={agendaStyles.actionRow}>
                <div className={agendaStyles.actionText}>
                  <strong>{card.title}</strong>
                  <span className={SIGNAL_PILL[resolveSemanticSignal(card.pillVariant)]}>{card.pill}</span>
                  <p>{card.body}</p>
                </div>
                <button type="button" className={agendaStyles.actionLink}
                  onClick={() => { if (card.patientId) onSelectPatient(card.patientId); onOpenArea(card.target); }}>{card.action}<ChevronRight size={14} aria-hidden="true" /></button>
              </li>)}
            </ul>
          </div>
        </section>}
      </div>
    </div>
  );
}

export { TurnoArea };
