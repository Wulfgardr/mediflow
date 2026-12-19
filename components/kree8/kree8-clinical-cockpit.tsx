'use client';

import sectionRecipe from '@/components/ink-section.module.css';

import dynamic from 'next/dynamic';
import { Suspense, type FocusEvent, type ReactNode, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useRouter } from 'next/navigation';
import { useRuntimeWorkspaceArea, useRuntimeWorkspaceCommand } from '@/components/runtime-twin-workspace';
import { CircleHelp } from 'lucide-react';

import { db } from '@/lib/db';
/* WUL-UIUX Fase 7: pipeline dati del Quadro condivisa con la Scheda. */
import {
  mapCheckupsForKree8,
  type Kree8Patient,
} from '@/lib/patient-workspace';
import { projectWorklistTodos, type WorklistTodos } from '@/lib/worklist-todo';
import { useLiveQueryState } from '@/lib/live-query';
import { subscribeClientAccountAuthority } from '@/lib/security/client-auth-api';
import { readCockpitRows } from './cockpit-read-snapshot';
import { readWorkspacePatientDirectory } from '@/lib/workspace-patient-directory';
import { ThemeToggle } from '@/components/theme-toggle';
// WUL-297: persistent privacy affordance in the app header.
import { PrivacyModeToggle } from '@/components/privacy-mode-toggle';
import { DiarioArea } from './areas/diario-area';
import { RepertoriArea } from './areas/repertori-area';
import { IncaricoArea } from './areas/incarico-area';
import type { CommandCenterMode } from './kree8-command-center';
import {
  AREA_ID_VALUES,
  AREAS,
  PRIMARY_AREA_IDS,
  Toolbar,
  buildGlobalDiaryState,
  classNames,
  mapPatientsForKree8,
  railAreaIsSelected,
} from './cockpit-shared';
import type {
  AreaId,
  ClinicalAgendaBridgeClientState,
  ClinicalAgendaBridgePreview,
  Kree8AgendaClientState,
  Kree8DiaryClientState,
  Kree8PatientClientState,
  StatusFilter,
} from './cockpit-shared';
import styles from './kree8-clinical-cockpit-shell.module.css';

const AREA_HINTS: Record<AreaId, string> = { turno: 'Appuntamenti e controlli in scadenza', incarico: 'Elenco dei pazienti in carico e ricerca', scheda: 'Quadro clinico del paziente aperto', diario: 'Ultime voci cliniche di tutti i pazienti', revisione: 'Documenti del paziente da rivedere', repertori: 'Cataloghi locali di farmaci, esenzioni, diagnosi e ausili', handoff: 'Servizi SISS e passaggi verso i portali regionali', governance: 'Impostazioni della postazione' };
import { useTerritorialPacks } from '@/lib/territorial-pack-client';
import { tooltipProps } from '@/lib/ui/tooltip';

function AreaLoading() {
  return <p role="status" data-area-loading>Caricamento…</p>;
}

const TurnoArea = dynamic(() => import('./areas/turno-area').then(module => module.TurnoArea), { loading: AreaLoading });
const SchedaArea = dynamic(() => import('./areas/scheda-area').then(module => module.SchedaArea), { loading: AreaLoading });
const LiveDocumentReviewArea = dynamic(() => import('./areas/live-document-review-area').then(module => module.LiveDocumentReviewArea), { loading: AreaLoading });
const LiveHandoffArea = dynamic(() => import('./areas/live-handoff-area').then(module => module.LiveHandoffArea), { loading: AreaLoading });
const LiveGovernanceArea = dynamic(() => import('./areas/live-governance-area').then(module => module.LiveGovernanceArea), { loading: AreaLoading });
const Kree8CommandCenter = dynamic(() => import('./kree8-command-center').then(module => module.Kree8CommandCenter), { loading: () => null });

export { AREA_ID_VALUES };
export type { AreaId };

function revealFocusedRailControl(event: FocusEvent<HTMLElement>): void {
  const rail = event.currentTarget;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return;

  const focusOutset =
    Number.parseFloat(getComputedStyle(rail).getPropertyValue('--k8-rail-focus-outset')) || 0;
  const horizontalDelta = () => {
    const railRect = rail.getBoundingClientRect();
    const targetRect = target.getBoundingClientRect();
    const scrollportLeft = railRect.left + rail.clientLeft;
    const scrollportRight = scrollportLeft + rail.clientWidth;
    const leftOverflow = targetRect.left - focusOutset - scrollportLeft;
    if (leftOverflow < 0) return leftOverflow;
    return Math.max(0, targetRect.right + focusOutset - scrollportRight);
  };

  if (horizontalDelta() === 0) return;
  target.scrollIntoView({ behavior: 'auto', block: 'nearest', inline: 'nearest' });
  const residualDelta = horizontalDelta();
  if (residualDelta === 0) return;

  const maxScrollLeft = Math.max(0, rail.scrollWidth - rail.clientWidth);
  rail.scrollLeft = Math.min(maxScrollLeft, Math.max(0, rail.scrollLeft + residualDelta));
}

/* ───────────────────────── shell ───────────────────────── */

function AreaContent({
  area,
  filter,
  setFilter,
  agendaBridge,
  patientState,
  agendaState,
  diaryState,
  worklistTodos,
  selectedPatient,
  selectedPatientId,
  patientSearchFocusSignal,
  onSelectPatient,
  onAlignPatient,
  onOpenArea,
  onRetryPatients,
  onRetryAgenda,
  onRetryDiary,
  onRetryTodos,
  territorialHandoff,
  commandTrigger,
}: {
  area: AreaId;
  filter: StatusFilter;
  setFilter: (filter: StatusFilter) => void;
  agendaBridge: ClinicalAgendaBridgeClientState;
  patientState: Kree8PatientClientState;
  agendaState: Kree8AgendaClientState;
  diaryState: Kree8DiaryClientState;
  worklistTodos: WorklistTodos;
  selectedPatient?: Kree8Patient | null;
  selectedPatientId?: string;
  patientSearchFocusSignal: number;
  onSelectPatient: (patientId: string) => void;
  onAlignPatient: (patientId: string) => void;
  onOpenArea: (area: AreaId) => void;
  onRetryPatients: () => void;
  onRetryAgenda: () => void;
  onRetryDiary: () => void;
  onRetryTodos: () => void;
  territorialHandoff: boolean;
  commandTrigger?: ReactNode;
}) {
  switch (area) {
    case 'turno':
      return (
        <TurnoArea
          filter={filter}
          setFilter={setFilter}
          agendaBridge={agendaBridge}
          patientState={patientState}
          agendaState={agendaState}
          onRetry={onRetryAgenda}
          commandTrigger={commandTrigger}
        />
      );
    case 'incarico':
      return (
        <IncaricoArea
          patients={patientState.patients}
          patientStatus={patientState.status}
          todos={worklistTodos}
          onRetryTodos={onRetryTodos}
          selectedPatientId={selectedPatientId}
          searchFocusSignal={patientSearchFocusSignal}
          onSelectPatient={onSelectPatient}
          onAlignPatient={onAlignPatient}
          onOpenArea={onOpenArea}
          territorialHandoff={territorialHandoff}
          onRetryPatients={onRetryPatients}
          commandTrigger={commandTrigger}
        />
      );
    case 'scheda':
      return (
        <SchedaArea patient={selectedPatient} />
      );
    case 'diario':
      return (
        <DiarioArea
          diaryState={diaryState}
          onOpenArea={onOpenArea}
          onSelectPatient={onSelectPatient}
          onRetry={onRetryDiary}
          commandTrigger={commandTrigger}
        />
      );
    case 'revisione':
      return (
        <LiveDocumentReviewArea
          patient={selectedPatient}
          key={selectedPatient?.id}
          onOpenArea={onOpenArea}
          commandTrigger={commandTrigger}
        />
      );
    case 'repertori':
      return <RepertoriArea commandTrigger={commandTrigger} />;
    case 'handoff':
      return territorialHandoff
        ? <LiveHandoffArea patient={selectedPatient} onOpenArea={onOpenArea} commandTrigger={commandTrigger} />
        : <SchedaArea patient={selectedPatient} />;
    case 'governance':
      return <LiveGovernanceArea patientCount={patientState.patients.length} commandTrigger={commandTrigger} />;
  }
}

const RECORD_PAGE_AREAS: ReadonlySet<AreaId> = new Set<AreaId>(['turno', 'incarico', 'diario', 'repertori', 'revisione', 'handoff', 'governance']);

function isRecordPageArea(area: AreaId, territorialHandoff: boolean): boolean {
  if (!RECORD_PAGE_AREAS.has(area)) return false;
  return area !== 'handoff' || territorialHandoff;
}

type Kree8ClinicalCockpitProps = {
  initialArea?: AreaId;
  initialPatientId?: string;
  operatorName?: string;
};

export function Kree8ClinicalCockpit({
  initialArea = 'turno',
  initialPatientId,
  operatorName: operatorNameProp,
}: Kree8ClinicalCockpitProps) {
  const router = useRouter();
  const territorialPacks = useTerritorialPacks();
  const territorialHandoff = territorialPacks.lombardy;
  const operatorName = operatorNameProp || 'Sessione locale';
  const [localArea, setLocalArea] = useState<AreaId | null>(null);
  const [previousRouteArea, setPreviousRouteArea] = useState(initialArea);
  if (previousRouteArea !== initialArea) {
    setPreviousRouteArea(initialArea);
    setLocalArea(null);
  }
  const area = localArea ?? initialArea;
  useRuntimeWorkspaceArea(area);
  const [areaFocusRequest, setAreaFocusRequest] = useState(0);
  const lastFocusedView = useRef({ area, request: areaFocusRequest });
  const [filter, setFilter] = useState<StatusFilter>('all');
  const [patientSearchFocusSignal, setPatientSearchFocusSignal] = useState(0);
  const [commandCenterMode, setCommandCenterMode] = useState<CommandCenterMode>(null);
  const openCommandCenter = useCallback(() => setCommandCenterMode('commands'), []);
  const commandsInWorkspace = useRuntimeWorkspaceCommand(openCommandCenter);
  const [agendaBridge, setAgendaBridge] = useState<ClinicalAgendaBridgeClientState>({
    status: 'idle',
  });
  const snapshotVisibility = useRef({ valid: true });
  const [, invalidateVisibleSnapshots] = useState(0);
  useEffect(() => {
    snapshotVisibility.current = { valid: true };
    const hide = () => {
      snapshotVisibility.current.valid = false;
      invalidateVisibleSnapshots(value => value + 1);
    };
    const show = () => {
      if (!snapshotVisibility.current.valid) snapshotVisibility.current = { valid: true };
    };
    window.addEventListener('pagehide', hide);
    window.addEventListener('pageshow', show);
    return () => {
      snapshotVisibility.current.valid = false;
      window.removeEventListener('pagehide', hide);
      window.removeEventListener('pageshow', show);
    };
  }, []);
  const [selectedPatientId, setSelectedPatientId] = useState<string | undefined>(initialPatientId);

  useEffect(() => {
    if (initialPatientId) setSelectedPatientId(initialPatientId);
  }, [initialPatientId]);

  /* only an explicit command writes the URL. Deriving a default or
     filtered selection from a late read must not cancel a pending Next link.
     Patch only the command's field so batched selection + navigation compose. */
  const updateLocation = useCallback((change: { area?: AreaId; patientId?: string }) => {
    if (window.location.pathname !== '/') return;
    const url = new URL(window.location.href);
    if (change.area) url.searchParams.set('area', change.area);
    if (change.patientId) url.searchParams.set('paziente', change.patientId);
    if (url.href !== window.location.href) window.history.replaceState(null, '', url);
  }, []);
  const selectPatient = useCallback((patientId: string) => {
    setSelectedPatientId(patientId);
    updateLocation({ patientId });
  }, [updateLocation]);

  /* ogni CTA interna termina sul titolo semantico della nuova area.
     La ricerca conserva invece il proprio target di focus dedicato. */
  const openArea = useCallback((nextArea: AreaId, focusDestination = true) => {
    if (window.location.pathname !== '/' || (nextArea === 'scheda')) {
      setLocalArea(nextArea);
    } else {
      setLocalArea(null);
      updateLocation({ area: nextArea });
    }
    if (focusDestination && nextArea === area) setAreaFocusRequest(current => current + 1);
  }, [area, updateLocation]);

  const focusAreaContent = useCallback((content: HTMLDivElement | null) => {
    if (!content || (lastFocusedView.current.area === area && lastFocusedView.current.request === areaFocusRequest)) return;
    let frame = 0;
    const focusArrivedArea = () => {
      frame = window.requestAnimationFrame(() => {
        lastFocusedView.current = { area, request: areaFocusRequest };
        const modal = document.querySelectorAll<HTMLElement>('[role="dialog"][aria-modal="true"]');
        if (Array.from(modal).some(dialog => dialog.getClientRects().length > 0)) return;
        const active = document.activeElement;
        if (active instanceof HTMLElement && (
          active.matches('input, textarea, select, [role="textbox"], [role="combobox"]') || active.isContentEditable
        )) return;
        const target = content.querySelector<HTMLElement>('h1, [role="heading"][aria-level="1"]') ?? content;
        target.tabIndex = -1;
        target.scrollIntoView({ behavior: 'auto', block: 'start' });
        target.focus({ preventScroll: true });
      });
    };
    const areaPending = () => content.querySelector('[data-area-loading]') !== null;
    if (!areaPending()) {
      focusArrivedArea();
      return () => window.cancelAnimationFrame(frame);
    }
    const arrival = new MutationObserver(() => {
      if (areaPending()) return;
      arrival.disconnect();
      focusArrivedArea();
    });
    arrival.observe(content, { childList: true, subtree: true });
    return () => {
      arrival.disconnect();
      window.cancelAnimationFrame(frame);
    };
  }, [area, areaFocusRequest]);

  /* owner unico dei soli comandi globali della shell. K1 conserva / e
     j/k nella worklist; i target editabili e modificatori non standard restano
     fuori da questa scorciatoia per non intercettare input dell'utente. */
  useEffect(() => {
    const handleGlobalCommand = (event: KeyboardEvent) => {
      if (event.defaultPrevented) return;
      if (event.key === 'Escape') {
        setCommandCenterMode(null);
        return;
      }
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      if ((event.metaKey || event.ctrlKey) && !event.altKey && event.key.toLocaleLowerCase('it-IT') === 'k') {
        event.preventDefault();
        setCommandCenterMode((current) => current === 'commands' ? null : 'commands');
        return;
      }
      if (event.key !== '?' || event.metaKey || event.ctrlKey || event.altKey) return;
      event.preventDefault();
      setCommandCenterMode('help');
    };
    window.addEventListener('keydown', handleGlobalCommand);
    return () => window.removeEventListener('keydown', handleGlobalCommand);
  }, []);

  const {
    data: patientSnapshot,
    error: livePatientError,
    loading: livePatientLoading,
    refresh: refreshPatients,
  } = useLiveQueryState(
    async () => readCockpitRows(({ signal }) => readWorkspacePatientDirectory(signal), snapshotVisibility.current),
    [],
    undefined,
    ['patients', 'patients_to_ambulatories'],
  );

  const { data: checkupSnapshot, loading: checkupLoading, error: checkupError, refresh: refreshCheckups } = useLiveQueryState(
    async () => readCockpitRows(options => db.checkups.query({ metadataOnly: true }).toArray(options), snapshotVisibility.current),
    [],
    undefined,
    ['checkups'],
  );

  const { data: diarySnapshot, loading: diaryLoading, error: diaryError, refresh: refreshDiary } = useLiveQueryState(
    async () => readCockpitRows(options => db.entries.query({ orderBy: 'date', orderDir: 'desc', limit: 50 }).toArray(options), snapshotVisibility.current),
    [],
    undefined,
    ['entries'],
  );

  useEffect(() => subscribeClientAccountAuthority(() => {
    invalidateVisibleSnapshots(value => value + 1);
    refreshPatients();
    refreshCheckups();
    refreshDiary();
  }), [refreshPatients, refreshCheckups, refreshDiary]);

  const livePatientRows = patientSnapshot?.isCurrent() ? patientSnapshot.rows : undefined;
  const liveCheckupRows = checkupSnapshot?.isCurrent() ? checkupSnapshot.rows : undefined;
  const worklistTodos = useMemo(() => projectWorklistTodos({
    data: liveCheckupRows, loading: checkupLoading, error: checkupError,
  }), [liveCheckupRows, checkupLoading, checkupError]);
  const liveDiaryRows = diarySnapshot?.isCurrent() ? diarySnapshot.rows : undefined;
  const mappedPatients = useMemo(() => mapPatientsForKree8([...(livePatientRows ?? [])].sort((left, right) =>
    new Date(right.updatedAt ?? right.createdAt ?? 0).getTime() - new Date(left.updatedAt ?? left.createdAt ?? 0).getTime())), [livePatientRows]);
  const patientState = useMemo((): Kree8PatientClientState => livePatientLoading ? { status: 'loading', patients: [] }
    : livePatientError || (patientSnapshot && !livePatientRows) ? { status: 'error', patients: [] } : { status: 'ready', patients: mappedPatients },
  [livePatientLoading, livePatientError, patientSnapshot, livePatientRows, mappedPatients]);
  const [selectionSource, setSelectionSource] = useState(patientState.patients);
  if (patientState.status === 'ready' && selectionSource !== patientState.patients) {
    setSelectionSource(patientState.patients);
    if (!selectedPatientId || !patientState.patients.some((patient) => patient.id === selectedPatientId)) {
      setSelectedPatientId(initialPatientId ?? patientState.patients[0]?.id);
    }
  }

  const selectedPatient = useMemo(
    () => {
      const selected = patientState.patients.find((patient) => patient.id === selectedPatientId);
      if (selected) return selected;
      if (initialPatientId && selectedPatientId === initialPatientId) return null;
      return patientState.patients[0] ?? null;
    },
    [initialPatientId, patientState.patients, selectedPatientId],
  );

  const folderPatientId = selectedPatientId ?? selectedPatient?.id;
  const liveSchedaHref = area !== 'scheda' ? null
    : folderPatientId ? `/patients/${folderPatientId}/modules#quadro`
      : selectedPatient?.modulesHref ?? null;
  useEffect(() => {
    if (!liveSchedaHref) return;
    router.push(liveSchedaHref);
  }, [liveSchedaHref, router]);
  function sectionRead(rows: unknown[] | undefined, loading: boolean, error: unknown, retain?: boolean) {
    const pending = livePatientLoading || loading;
    const failed = Boolean(livePatientError || error);
    const canRefresh = Boolean(livePatientRows && rows);
    const hasSnapshot = canRefresh && (!(pending || failed) || Boolean(patientSnapshot?.retainOnRefresh && retain));
    const status: Kree8AgendaClientState['status'] = pending ? 'loading' : failed ? 'error' : hasSnapshot ? 'ready' : 'loading';
    return { status, hasSnapshot, canRefresh, patientsUnavailable: Boolean(livePatientError) };
  }
  const agendaRead = sectionRead(liveCheckupRows, checkupLoading, checkupError, checkupSnapshot?.retainOnRefresh);
  const agendaRows = area === 'turno' && agendaRead.hasSnapshot ? liveCheckupRows : undefined;
  const today = new Date().setHours(0, 0, 0, 0);
  const agendaProjection = useMemo(() => agendaRows ? mapCheckupsForKree8(agendaRows, mappedPatients, today)
    : { rows: [] }, [agendaRows, mappedPatients, today]);
  const agendaState: Kree8AgendaClientState = {
    ...agendaRead,
    ...agendaProjection,
  };
  const diaryRead = sectionRead(liveDiaryRows, diaryLoading, diaryError, diarySnapshot?.retainOnRefresh);
  const diaryHasSnapshot = diaryRead.hasSnapshot;
  const inDiary = area === 'diario';
  const diaryProjection = useMemo(() => diaryHasSnapshot
    ? buildGlobalDiaryState(liveDiaryRows!, mappedPatients, inDiary)
    : { entries: [], activeCount: 0, patientCount: 0 }, [diaryHasSnapshot, liveDiaryRows, mappedPatients, inDiary]);
  const diaryState: Kree8DiaryClientState = {
    ...diaryProjection,
    ...diaryRead,
  };

  useEffect(() => {
    if (area !== 'turno') return;

    const controller = new AbortController();
    setAgendaBridge({ status: 'loading' });

    fetch('/api/clinical-agenda/candidates?days=45&pastDays=1&limit=6', {
      cache: 'no-store',
      signal: controller.signal,
    })
      .then((response) => {
        if (!response.ok) throw new Error('clinical agenda bridge unavailable');
        return response.json() as Promise<ClinicalAgendaBridgePreview>;
      })
      .then((data) => {
        setAgendaBridge({ status: 'ready', data });
      })
      .catch((error: Error) => {
        if (error.name === 'AbortError') return;
        setAgendaBridge({ status: 'error' });
      });

    return () => controller.abort();
  }, [area]);

  const patientNavMeta =
    patientState.status === 'ready'
      ? String(patientState.patients.filter((patient) => patient.list === 'attivi').length)
      : patientState.status === 'error'
        ? 'n.d.'
        : '…';
  const diaryNavMeta = diaryState.status === 'ready' ? String(diaryState.activeCount) : '…';

  const recordPage = isRecordPageArea(area, territorialHandoff);
  const commandTrigger = recordPage ? (
    <button
      type="button"
      className={classNames(styles.commandTrigger, 'min-[1001px]:hidden!')}
      onClick={openCommandCenter}
      aria-label="Apri comandi e aiuto tastiera"
      data-tooltip="Comandi e scorciatoie da tastiera" data-tooltip-shortcut="?"
      data-mobile-commands={commandsInWorkspace ? 'workspace' : undefined}
    >
      <CircleHelp size={16} aria-hidden="true" />
    </button>
  ) : undefined;

  return (
    <div
      className={`${styles.shell} ${sectionRecipe.sections}`}
      aria-label="MediFlow · spazio clinico Kree8"
      data-testid="lume-frame"
      data-lume-frame-element="shell"
    >
      <aside
        className={styles.rail}
        data-testid="lume-frame-rail"
        data-lume-frame-element="rail"
        onFocusCapture={revealFocusedRailControl}
      >
        <div className={styles.brand}>
          <span className={styles.brandMark}>MF</span>
          <span className={styles.brandWord}>MEDIFLOW</span>
          <span className={styles.brandActions}>
            {/* WUL-297: persistent privacy affordance in the app header */}
            <PrivacyModeToggle />
            <span className={styles.brandThemeToggle}>
              <ThemeToggle />
            </span>
            {/* WUL-UIUX: campanella rimossa: sembrava un centro notifiche
                ma non faceva nulla. Torna quando esistera un centro notifiche reale. */}
          </span>
        </div>

        <span className={styles.railLabel}>Navigazione</span>
        {AREAS.filter((a) => PRIMARY_AREA_IDS.includes(a.id)).map((a) => {
          const selected = railAreaIsSelected(a.id, area);
          const navMeta =
            a.id === 'incarico'
              ? patientNavMeta
              : a.id === 'diario'
                ? diaryNavMeta
                : a.meta;
          return (
            <button {...tooltipProps(AREA_HINTS[a.id])}
              key={a.id}
              type="button"
              onClick={() => openArea(a.id)}
              className={classNames(styles.navItem, selected && styles.navSelected)}
              aria-current={selected ? 'page' : undefined}
              data-lume-frame-nav="true"
              data-lume-frame-element="nav-item"
            >
              <span>{a.label}</span>
              {navMeta && <span className={`${styles.navMeta} lume-registro`}>{navMeta}</span>}
            </button>
          );
        })}

        <div className={styles.railFooter}>
          {/* WUL-UIUX: un solo ThemeToggle (qui rimosso): era renderizzato
              due volte, nel brand e a piè rail, con lo stesso stato. */}
          <span className={styles.railTag}>
            <span className={styles.railDot} />
            Mac principale
          </span>
        </div>
      </aside>

      <section
        className={styles.canvas}
        data-lume-context={area}
        data-testid="lume-frame-canvas"
        data-lume-frame-element="canvas"
      >
        {recordPage ? null : <Toolbar
          activeArea={area}
          filter={filter}
          setFilter={setFilter}
          onOpenArea={openArea}
          onSearchRequest={() => {
            openArea('incarico', false);
            setPatientSearchFocusSignal((current) => current + 1);
          }}
          onOpenCommand={openCommandCenter}
          commandsInWorkspace={commandsInWorkspace}
          operatorName={operatorName}
        />}
        <div
          className={styles.framePanel}
          data-testid="lume-frame-panel"
          data-lume-frame-element="panel"
        >
          <main
            tabIndex={-1}
            className={styles.focusSurface}
            data-lume-focus="true"
            data-testid="lume-frame-focus"
            data-lume-frame-element="focus"
          >
            {/* WUL-UIUX: where-am-i persistente nelle sotto-aree paziente
                (il rail le colora come Pazienti): tab Quadro / Documenti / SISS con
                aria-current e nome del paziente attivo. */}
            {(area === 'scheda' || area === 'revisione' || area === 'handoff') ? (
              <nav className={styles.subareaTabs} aria-label="Sezioni del paziente">
                {selectedPatient ? (
                  <span className={styles.subareaPatient}>{selectedPatient.name}</span>
                ) : null}
                {([
                  { id: 'scheda' as AreaId, label: 'Quadro' },
                  { id: 'revisione' as AreaId, label: 'Documenti' },
                  { id: 'handoff' as AreaId, label: 'SISS' },
                ]).filter((tab) => tab.id !== 'handoff' || territorialHandoff).map((tab) => (
                  <button {...tooltipProps(AREA_HINTS[tab.id])}
                    key={tab.id}
                    type="button"
                    onClick={() => openArea(tab.id)}
                    aria-current={area === tab.id ? 'page' : undefined}
                    className={`${styles.subareaTab} ${area === tab.id ? styles.subareaTabActive : ''}`}
                  >
                    {tab.label}
                  </button>
                ))}
              </nav>
            ) : null}
            <Suspense fallback={<AreaLoading />}>
              <div ref={focusAreaContent} className={styles.focusContent}>
                <AreaContent
                  setFilter={setFilter}
                  area={area}
                  filter={filter}
                  agendaBridge={agendaBridge}
                  patientState={patientState}
                  agendaState={agendaState}
                  diaryState={diaryState}
                  worklistTodos={worklistTodos}
                  onRetryTodos={refreshCheckups}
                  territorialHandoff={territorialHandoff}
                  selectedPatient={selectedPatient}
                  selectedPatientId={selectedPatientId}
                  patientSearchFocusSignal={patientSearchFocusSignal}
                  onSelectPatient={selectPatient}
                  onAlignPatient={setSelectedPatientId}
                  onOpenArea={openArea}
                  onRetryPatients={refreshPatients}
                  onRetryAgenda={() => { refreshPatients(); refreshCheckups(); }}
                  onRetryDiary={() => { refreshPatients(); refreshDiary(); }}
                  commandTrigger={commandTrigger}
                />
              </div>
            </Suspense>
          </main>
        </div>
      </section>

      {commandCenterMode && (
        <Suspense fallback={null}>
          <Kree8CommandCenter
            mode={commandCenterMode}
            onClose={() => setCommandCenterMode(null)}
            onOpenArea={openArea}
            onSearchRequest={() => {
              openArea('incarico', false);
              setPatientSearchFocusSignal((current) => current + 1);
            }}
            onShowHelp={() => setCommandCenterMode('help')}
          />
        </Suspense>
      )}

    </div>
  );
}

export default Kree8ClinicalCockpit;
