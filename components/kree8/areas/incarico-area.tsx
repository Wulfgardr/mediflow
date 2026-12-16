import { useCallback, useEffect, useMemo, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import { useVirtualizer } from '@tanstack/react-virtual';
import Link from 'next/link';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { effectiveBirthDatePrecision } from '@/lib/patient-identity';
import { beginPatientOpening } from '@/lib/patient-opening';
import { useRouter } from 'next/navigation';
import {
  CalendarClock,
  Ellipsis,
  FileSearch,
  FileText,
  Import,
  Plus,
  Search,
  Stethoscope,
  UserSquare2,
  Workflow,
  X,
} from 'lucide-react';

import {
  DiagnosisPill,
  classNames,
  normalizeClinicalSearch,
  patientSearchText,
} from '../cockpit-shared';
import type { AreaId, InboxScope, Kree8PatientStatus } from '../cockpit-shared';
import type { InboxList, Kree8Patient } from '@/lib/patient-workspace';
import type { WorklistTodos } from '@/lib/worklist-todo';
import { formatWorkspaceDate, parseDiagnosisLabels } from '@/lib/patient-workspace';
import { nextVirtualRowIndex, type VirtualListNavigationKey } from '@/lib/kree8-keyboard-navigation';
import styles from '../kree8-clinical-cockpit-foundation.module.css';
import patientStyles from '../kree8-clinical-cockpit-patient-inbox.module.css';
import { useDirectoryReturn } from '@/components/runtime-twin-workspace';
import surface from '@/components/record-surface.module.css';
import { PageHeader } from '@/components/ui/page-header';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import type { SemanticSignal } from '@/lib/ui-semantic-signal';

const STATUS_PILL: Record<SemanticSignal, string> = {
  neutral: surface.pillNeutral,
  success: surface.pillSuccess,
  warning: surface.pillWarning,
  critical: surface.pillCritical,
  plum: surface.pillProposal,
};

/* ───────────────────────── Pazienti in carico ───────────────────────── */

function WorklistTodo({ todos, patientId }: { todos: WorklistTodos; patientId: string }) {
  const item = todos.status === 'ready' ? todos.byPatient.get(patientId) : undefined;
  return <span className={`${patientStyles.patientTodo} ${todos.status === 'ready' && !item ? patientStyles.todoEmpty : ''}`} data-worklist-todo={todos.status}>
    {todos.status !== 'ready' ? todos.status === 'loading' ? 'Lettura controlli…' : 'Controlli non disponibili'
      : item ? <><PrivacyBlur>{item.next.title || 'Controllo pianificato'}</PrivacyBlur><span className={patientStyles.todoDetail}>{formatWorkspaceDate(item.next.date)}</span>{item.count > 1 ? <span className={patientStyles.todoDetail}><span aria-label={item.count === 2 ? 'Un altro controllo' : `Altri ${item.count - 1} controlli`}>+{item.count - 1}</span></span> : null}</>
        : 'Nessun controllo aperto'}
  </span>;
}

function IncaricoArea({
  patients,
  patientStatus,
  todos,
  onRetryTodos,
  selectedPatientId,
  searchFocusSignal,
  onSelectPatient,
  onAlignPatient,
  onOpenArea,
  territorialHandoff = true,
  onRetryPatients,
  isReview,
  commandTrigger,
}: {
  patients: Kree8Patient[];
  patientStatus: Kree8PatientStatus;
  todos: WorklistTodos;
  onRetryTodos?: () => void;
  selectedPatientId?: string;
  searchFocusSignal: number;
  onSelectPatient: (patientId: string) => void;
  onAlignPatient: (patientId: string) => void;
  onOpenArea: (area: AreaId) => void;
  /** SISS e portali: solo col pacchetto Lombardia attivo. */
  territorialHandoff?: boolean;
  onRetryPatients?: () => void;
  isReview: boolean;
  commandTrigger?: ReactNode;
}) {
  const router = useRouter();
  const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode ?? false;
  const createRef = useRef<HTMLAnchorElement>(null);
  const directoryReturn = useDirectoryReturn();
  const [scope, setScope] = useState<InboxScope>(directoryReturn?.current?.scope ?? 'ambulatorio');
  const [list, setList] = useState<InboxList>(directoryReturn?.current?.list ?? 'attivi');
  const [query, setQuery] = useState(directoryReturn?.current?.query ?? '');
  const rememberRow = (patientId: string) => {
    if (directoryReturn) directoryReturn.current = { patientId, query, scope, list, restore: true };
  };
  const openRecord = (patient: Kree8Patient) => { rememberRow(patient.id); if (!isReview) beginPatientOpening(patient.id); router.push(patient.modulesHref); };
  const searchInputRef = useRef<HTMLInputElement>(null);
  const attachSearchInput = useCallback((input: HTMLInputElement | null) => {
    searchInputRef.current = input;
    if (input && window.location.hash === '#ricerca-pazienti') input.focus();
  }, []);
  const normalizedQuery = useMemo(() => normalizeClinicalSearch(query), [query]);

  useEffect(() => {
    if (searchFocusSignal <= 0) return;
    searchInputRef.current?.focus();
    searchInputRef.current?.select();
  }, [searchFocusSignal]);

  const searchIndex = useMemo(() => patients.filter(p => scope === 'tutti' || p.scope === scope).map(p => ({
    p, text: patientSearchText(p), name: normalizeClinicalSearch(p.name),
    codes: [p.code, p.raw.taxCode ?? ''].map(normalizeClinicalSearch),
  })), [patients, scope]);
  const { visible, otherCount, names } = useMemo(() => {
    const tokens = normalizedQuery.split(/\s+/).filter(Boolean);
    const matches = (value: string, name: string) => tokens.every(token => tokens.length < 2 || token.length > 2 ? value.includes(token) : ` ${name}`.includes(` ${token}`));
    const buckets: Kree8Patient[][] = [[], [], []];
    const names = new Map<string, number>();
    let otherCount = 0;
    for (const { p, text, name, codes } of searchIndex) {
      if (!matches(text, name)) continue;
      if (p.list !== list) { otherCount++; continue; }
      names.set(p.name, (names.get(p.name) ?? 0) + 1);
      buckets[normalizedQuery && codes.includes(normalizedQuery) ? 0 : matches(name, name) ? 1 : 2].push(p);
    }
    return { visible: buckets.flat(), otherCount, names };
  }, [searchIndex, normalizedQuery, list]);
  const other = list === 'attivi' ? 'archivio' : 'attivi';

  const selected = visible.find((p) => p.id === selectedPatientId) ?? visible[0] ?? null;

  /* a filtered directory can display its first visible record while
     the cockpit still retains an archived/nonmatching patient. Keep actions
     and the visible record aligned in the proposal. This changes view state. */
  useEffect(() => {
    if (selected && selected.id !== selectedPatientId) onAlignPatient(selected.id);
  }, [selected, selectedPatientId, onAlignPatient]);

  const overflowActions: Array<{ href?: string; icon: ReactNode; label: string; run?: () => void }> = selected ? [
    { label: 'Quadro', icon: <FileSearch size={14} aria-hidden="true" />, run: () => onOpenArea('scheda') },
    { label: 'Nuova voce', icon: <Plus size={14} aria-hidden="true" />, href: `${selected.href}/modules?voce=nuova` },
    { label: 'Documenti', icon: <FileText size={14} aria-hidden="true" />, href: `${selected.modulesHref}#documenti` },
    ...(territorialHandoff ? [{ label: 'Prepara SISS', icon: <Workflow size={14} aria-hidden="true" />, run: () => onOpenArea('handoff') }] : []),
  ] : [];

  const patientListParentRef = useRef<HTMLDivElement>(null);
  const pendingRowPatientId = useRef<string | null>(null);
  const rowFocusRequest = useRef(0);
  const rowFocusFrame = useRef<number | null>(null);
  useEffect(() => () => {
    rowFocusRequest.current += 1;
    if (rowFocusFrame.current !== null) window.cancelAnimationFrame(rowFocusFrame.current);
  }, []);

  const patientRowVirtualizer = useVirtualizer({
    count: visible.length,
    getScrollElement: () => patientListParentRef.current,
    estimateSize: () => 40,
    overscan: 8,
  });
  useEffect(() => { patientRowVirtualizer.measure(); }, [patientRowVirtualizer]);

  /* il focus segue l'indice completo, non il sottoinsieme DOM prodotto
     dalla virtualizzazione. Dopo lo scroll attende il nuovo render e porta il
     focus sulla riga corrispondente. */
  const focusRowAtIndex = useCallback((requestedIndex: number) => {
    if (visible.length === 0) return;
    const index = Math.min(visible.length - 1, Math.max(0, requestedIndex));
    const patient = visible[index];
    if (!patient) return;
    // virtualisation may defer focus. A later key command, focus outside
    // the list or unmount owns the destination before this frame can run.
    const request = ++rowFocusRequest.current;
    const list = patientListParentRef.current;
    if (!list) return;
    if (rowFocusFrame.current !== null) window.cancelAnimationFrame(rowFocusFrame.current);
    pendingRowPatientId.current = patient.id;
    list.focus({ preventScroll: true });
    onSelectPatient(patient.id);
    patientRowVirtualizer.scrollToIndex(index, { align: 'auto' });

    const focusRenderedRow = (attempts: number) => {
      rowFocusFrame.current = null;
      if (rowFocusRequest.current !== request) return;
      if (document.activeElement !== list) {
        pendingRowPatientId.current = null;
        return;
      }
      const row = list.querySelector<HTMLButtonElement>(
        `[data-patient-id="${CSS.escape(patient.id)}"]`,
      );
      if (row) {
        pendingRowPatientId.current = null;
        row.focus();
        return;
      }
      if (attempts > 0) rowFocusFrame.current = window.requestAnimationFrame(() => focusRenderedRow(attempts - 1));
    };
    focusRenderedRow(3);
  }, [onSelectPatient, patientRowVirtualizer, visible]);

  // The unlocked workspace owns this view context; locking clears it with the frame.
  useEffect(() => {
    const saved = directoryReturn?.current;
    if (!saved?.restore || patientStatus !== 'ready') return;
    const index = visible.findIndex(patient => patient.id === saved.patientId);
    saved.restore = false;
    if (index >= 0) focusRowAtIndex(index);
  }, [directoryReturn, patientStatus, visible, focusRowAtIndex]);

  const searchKey = (event: ReactKeyboardEvent<HTMLInputElement>) => {
    if (event.nativeEvent.isComposing) return;
    if (event.key === 'Escape' && query) { event.preventDefault(); setQuery(''); return; }
    if (!['ArrowDown', 'ArrowUp', 'Enter'].includes(event.key)) return;
    event.preventDefault();
    if (event.key === 'Enter' && visible.length === 1 && !isReview) openRecord(visible[0]);
    else if (event.key === 'Enter' && !visible.length) createRef.current?.focus();
    else focusRowAtIndex(event.key === 'ArrowUp' ? visible.length - 1 : 0);
  };

  const currentRowIndex = useCallback((target: EventTarget | null) => {
    const focusedRow = target instanceof HTMLElement
      ? target.closest<HTMLElement>('[data-patient-index]')
      : null;
    const parsed = focusedRow ? Number(focusedRow.dataset.patientIndex) : Number.NaN;
    if (Number.isInteger(parsed)) return parsed;
    const pending = target === patientListParentRef.current ? pendingRowPatientId.current : null;
    const selectedIndex = visible.findIndex((patient) => patient.id === (pending ?? selectedPatientId));
    return selectedIndex >= 0 ? selectedIndex : 0;
  }, [selectedPatientId, visible]);

  const navigateRows = useCallback((key: VirtualListNavigationKey, target: EventTarget | null) => {
    const viewportHeight = patientListParentRef.current?.clientHeight ?? 62;
    const index = nextVirtualRowIndex({
      key,
      currentIndex: currentRowIndex(target),
      rowCount: visible.length,
      pageSize: Math.max(1, Math.floor(viewportHeight / 40)),
    });
    if (index !== null) focusRowAtIndex(index);
  }, [currentRowIndex, focusRowAtIndex, visible.length]);

  const handleListKeyDown = (event: ReactKeyboardEvent<HTMLDivElement>) => {
    const navigationKeys: VirtualListNavigationKey[] = [
      'ArrowDown', 'ArrowUp', 'j', 'k', 'Home', 'End', 'PageDown', 'PageUp',
    ];
    if (navigationKeys.includes(event.key as VirtualListNavigationKey)) {
      event.preventDefault();
      navigateRows(event.key as VirtualListNavigationKey, event.target);
      return;
    }
    if (event.key !== 'Enter') return;
    const row = event.target instanceof HTMLElement ? event.target.closest<HTMLElement>('[data-patient-id]') : null;
    const patient = visible.find(item => item.id === (row?.dataset.patientId ?? pendingRowPatientId.current));
    if (!patient) return;
    event.preventDefault();
    onSelectPatient(patient.id);
    if (isReview) onOpenArea('scheda');
    else openRecord(patient);
  };

  /* scorciatoie contestuali, disattivate nei campi editabili. */
  useEffect(() => {
    const handleGlobalKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target;
      if (target instanceof HTMLElement) {
        const tag = target.tagName;
        if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || target.isContentEditable) return;
      }
      if (event.key === '/') {
        event.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
      }
      else if (event.key === 'n' || event.key === 'N') {
        event.preventDefault();
        const patient = visible[currentRowIndex(document.activeElement)];
        router.push(patient ? `${patient.href}/modules?voce=nuova` : '/patients/new');
      } else if (event.key === 'j' || event.key === 'k') {
        event.preventDefault();
        navigateRows(event.key, document.activeElement);
      }
    };
    document.addEventListener('keydown', handleGlobalKeyDown);
    return () => document.removeEventListener('keydown', handleGlobalKeyDown);
  }, [currentRowIndex, navigateRows, router, visible]);

  return (
    <div className={classNames(surface.page, patientStyles.directory)} data-record-page onClickCapture={event => {
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (selected && anchor?.getAttribute('href')?.startsWith(`/patients/${selected.id}/`)) rememberRow(selected.id);
    }} data-patient-directory="proposal">
      <PageHeader title="Pazienti" actions={<><PatientSheetMenu label="Importa" trigger={props => <button {...props} className="mf-button-secondary"><Import size={16} aria-hidden />Importa</button>}>
        <Link prefetch={false} href="/patients/import" role="menuitem" tabIndex={-1} className="mf-popover-row">Elenco CSV</Link><Link prefetch={false} href="/patients/import/dossier" role="menuitem" tabIndex={-1} className="mf-popover-row">Documenti da cartella</Link>
      </PatientSheetMenu><Link prefetch={false} href="/patients/new" className="mf-button-primary" data-lume-action="primary"><Plus size={16} aria-hidden />Nuova scheda</Link></>} />
      <div className={patientStyles.directoryToolbar} data-patient-directory-tools>
        <label className={classNames('mf-composite-field', patientStyles.patientSearchField)}>
          <Search size={16} aria-hidden="true" />
          <input id="ricerca-pazienti" ref={attachSearchInput} onKeyDown={searchKey} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Nome, codice o diagnosi" aria-label="Cerca nella lista pazienti" />
          <button type="button" className={classNames('mf-button-icon h-[44px]! min-h-[44px]! min-w-[44px]!', !query && 'invisible')} aria-label="Cancella la ricerca" data-tooltip="Cancella la ricerca" aria-hidden={!query || undefined} tabIndex={query ? 0 : -1} onClick={() => { setQuery(''); searchInputRef.current?.focus(); }}><X size={16} aria-hidden="true" /></button>
        </label>
        <div className={classNames(surface.segmented, patientStyles.inboxScope)} role="group" aria-label="Stato elenco">
          <button type="button" aria-pressed={list === 'attivi'} onClick={() => setList('attivi')}>Attivi</button>
          <button type="button" aria-pressed={list === 'archivio'} onClick={() => setList('archivio')}>Archivio</button>
        </div>
        {isReview ? <select className={patientStyles.scopeSelect} aria-label="Ambito pazienti" value={scope} onChange={event => setScope(event.target.value as InboxScope)}><option value="ambulatorio">Ambulatorio locale</option><option value="network">Rete locale</option><option value="tutti">Tutti gli ambulatori</option></select> : null}
      </div>
      <div className={patientStyles.inboxLayout}>
        <section className={classNames(surface.tray, patientStyles.worklistPanel)} data-record-tray="elenco" aria-label={list === 'attivi' ? 'Pazienti in carico' : 'Archivio pazienti'} data-testid="lume-worklist">
          <header className={patientStyles.worklistPanelHeader}>
            {patientStatus === 'ready' ? <span className={patientStyles.resultCount}>{visible.length} {visible.length === 1 ? 'risultato' : 'risultati'}</span> : null}
            <span className={patientStyles.listTools}>
              <span className={patientStyles.keyboardHint}>↑ ↓ scorri · Invio apri · / cerca</span>
              {commandTrigger}
            </span>
          </header>
          <div className={classNames(surface.island, patientStyles.listIsland)}>
            <div className={patientStyles.columnHeadings} aria-hidden="true"><span data-worklist-column>Paziente</span><span data-worklist-column>Età</span><span data-worklist-column>Problema principale</span><span data-worklist-column>Aggiornato</span><span data-worklist-column>Da fare</span></div>
            {patientStatus === 'ready' && todos.status !== 'ready' ? (
              <div className={patientStyles.todoReadState} role={todos.status === 'loading' ? 'status' : 'alert'}>
                <span>{todos.status === 'loading' ? 'Lettura dei controlli in corso…' : todos.status === 'error' ? '◆ Impossibile leggere i controlli.' : '▲ La lettura dei controlli non è disponibile.'}</span>
                {todos.status === 'error' && onRetryTodos ? <button type="button" className={patientStyles.directoryAction} onClick={onRetryTodos}>Riprova controlli</button> : null}
              </div>
            ) : null}
            {patientStatus === 'idle' || patientStatus === 'loading' ? (
              <div className={patientStyles.listState} role="status" aria-live="polite" aria-label="Caricamento pazienti">
                <p>Caricamento pazienti</p>
                <div className="mf-skeleton h-10" />
                <div className="mf-skeleton h-10" />
                <div className="mf-skeleton h-10" />
              </div>
            ) : patientStatus === 'error' ? (
              <div className={patientStyles.listState} role="alert">
                <p>Lista pazienti non disponibile. Verifica sessione e servizi locali.</p>
                {onRetryPatients ? (
                  <button type="button" className={patientStyles.directoryAction} onClick={onRetryPatients}>
                    Riprova
                  </button>
                ) : null}
              </div>
            ) : visible.length === 0 ? (
              <div className={patientStyles.listState}>
                {normalizedQuery ? <>
                  <p role="status">Nessun paziente per “<PrivacyBlur>{query.trim()}</PrivacyBlur>”.</p>
                  {otherCount > 0 && <button type="button" className="mf-button-secondary" onClick={() => setList(other)}>Mostra {otherCount} in {other === 'archivio' ? 'Archivio' : 'Attivi'}</button>}
                  <button type="button" className="mf-button-text" onClick={() => { setQuery(''); searchInputRef.current?.focus(); }}>Cancella la ricerca</button>
                  <Link ref={createRef} className="mf-button-primary" href="/patients/new?da=ricerca">Crea scheda</Link>
                  <Link className="mf-button-text" href="/patients/new?da=ricerca&senzaId=1">Senza identificativo</Link>
                </> : <p role="status">Nessun paziente nell’elenco selezionato.</p>}
              </div>
            ) : (
              <div
                ref={patientListParentRef}
                className={patientStyles.patientListViewport}
                role="listbox"
                tabIndex={-1}
                aria-label="Elenco pazienti in carico"
                data-testid="lume-patient-list"
                onKeyDown={handleListKeyDown}
              >
                <div
                  className={patientStyles.patientList}
                  style={{
                    height: `${patientRowVirtualizer.getTotalSize()}px`,
                  }}
                >
                  {patientRowVirtualizer.getVirtualItems().map((virtualRow) => {
                    const p = visible[virtualRow.index];
                    const birth = effectiveBirthDatePrecision(p.raw) === 'exact' && p.raw.birthDate
                      ? new Date(p.raw.birthDate).toLocaleDateString('it-IT') : p.raw.birthYear;
                    const isSelected = p.id === selected?.id;
                    const recordedDiagnoses = parseDiagnosisLabels(p.raw.diagnoses);
                    const diagnosisParts = recordedDiagnoses[0]?.split(' · ') ?? [];
                    const diagnosisDescription = diagnosisParts.length > 1 ? diagnosisParts.slice(1).join(' · ') : diagnosisParts[0];
                    return (
                      <div
                        key={p.id}
                        ref={patientRowVirtualizer.measureElement}
                        data-index={virtualRow.index}
                        className={patientStyles.patientRowWrap}
                        role="presentation"
                        style={{
                          position: 'absolute',
                          top: 0,
                          left: 0,
                          width: '100%',
                          transform: `translateY(${virtualRow.start}px)`,
                        }}
                      >
                        <button
                          type="button"
                          className={classNames(
                            patientStyles.patientRow,
                            isSelected && patientStyles.patientRowSelected,
                          )}
                          onClick={event => {
                            onSelectPatient(p.id);
                            if (!isReview && event.detail < 2 && ((event.target instanceof Element && event.target.closest('[data-open-record]')) || window.matchMedia('(max-width: 850px)').matches)) openRecord(p);
                          }}
                          onDoubleClick={event => { if (!isReview && !(event.target instanceof Element && event.target.closest('[data-open-record]')) && !window.matchMedia('(max-width: 850px)').matches) openRecord(p); }}
                          role="option"
                          aria-selected={isSelected}
                          tabIndex={isSelected ? 0 : -1}
                          data-patient-index={virtualRow.index}
                          data-patient-id={p.id}
                          data-testid="lume-patient-row"
                        >
                          <span className={patientStyles.recordIdentity}>
                            <strong data-open-record={isReview ? undefined : 'true'}><PrivacyBlur>{p.name}</PrivacyBlur></strong>
                            {names.get(p.name)! > 1 && birth && <PrivacyBlur className={patientStyles.birth}>{birth}</PrivacyBlur>}
                            <PrivacyBlur className="sr-only">{diagnosisDescription || 'Diagnosi non registrata'}</PrivacyBlur>
                          </span>
                          <PrivacyBlur className={patientStyles.recordAge}>{p.ageLabel}</PrivacyBlur>
                          <span aria-hidden="true" className={patientStyles.recordDiagnosis}>{diagnosisDescription ? <PrivacyBlur>{diagnosisDescription}</PrivacyBlur> : <span className={patientStyles.todoEmpty}>Diagnosi non registrata</span>}</span>
                          <span className={patientStyles.patientWhen} data-testid="lume-patient-when">{p.lastTouch}</span>
                          <WorklistTodo todos={todos} patientId={p.id} />
                        </button>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>
        </section>

        {patientStatus === 'ready' && selected ? (
          <aside
            className={classNames(surface.tray, patientStyles.caseLens)}
            key={selected.id}
            data-record-tray="anteprima"
            aria-label={isPrivacyMode ? 'Anteprima paziente' : `Anteprima paziente: ${selected.name}`}
            data-testid="lume-patient-lens"
          >
            <h2 className={classNames(surface.zoneTitle, patientStyles.caseLensName)}><PrivacyBlur>{selected.name}</PrivacyBlur></h2>
            <p className={patientStyles.caseLensAtoms} data-testid="lume-patient-atoms">
              <span><PrivacyBlur>{selected.ageLabel}</PrivacyBlur></span>
              <span aria-hidden="true">·</span>
              <span>aggiornato {selected.lastTouch}</span>
              <span aria-hidden="true">·</span>
              <span><PrivacyBlur>{selected.pathway}</PrivacyBlur></span>
            </p>
            <div className={classNames(patientStyles.caseLensActions, patientStyles.worklistLensActions)}>
              <Link prefetch={!isReview} onNavigate={() => { if (!isReview) beginPatientOpening(selected.id); }} href={selected.modulesHref} className={classNames(styles.ghostBtn, patientStyles.directoryAction)} data-lume-action="secondary">
                <UserSquare2 size={14} aria-hidden="true" />
                Apri scheda paziente
              </Link>
              <PatientSheetMenu key={selected.id} label="Azioni paziente" className={patientStyles.caseLensActionOverflow}
                trigger={props => <button {...props} className={patientStyles.caseLensOverflowTrigger}
                  aria-label="Altre azioni paziente" data-tooltip="Altre azioni paziente" data-lume-action="overflow">
                  <Ellipsis size={18} aria-hidden="true" />
                </button>}>
                {overflowActions.map(({ href, icon, label, run }) => href ? (
                  <Link prefetch={false} key={label} href={href} className={patientStyles.caseLensMenuItem} role="menuitem" tabIndex={-1}>
                    {icon}{label}
                  </Link>
                ) : (
                  <button key={label} type="button" className={patientStyles.caseLensMenuItem} role="menuitem" tabIndex={-1} onClick={run}>
                    {icon}{label}
                  </button>
                ))}
              </PatientSheetMenu>
            </div>
            <section className={surface.island} aria-labelledby="lente-quadro">
              <div className={surface.islandHeader}>
                <span className={surface.islandIcon} aria-hidden="true"><Stethoscope size={15} /></span>
                <h3 id="lente-quadro">Quadro</h3>
                <span className={STATUS_PILL[selected.status]}>{selected.statusLabel}</span>
              </div>
              <ul
                className={patientStyles.caseLensDiagnoses}
                aria-label={isPrivacyMode ? 'Diagnosi codificate' : `Diagnosi codificate di ${selected.name}`}
                data-lume-diagnosis-list="true"
              >
                {selected.diagnoses.map((d) => (
                  <li key={d} className={patientStyles.patientDiagnosisPill}>
                    <PrivacyBlur><DiagnosisPill diagnosis={d} /></PrivacyBlur>
                  </li>
                ))}
              </ul>
              {selected.summary ? <p className={patientStyles.caseLensSummary}><PrivacyBlur>{selected.summary}</PrivacyBlur></p> : null}
              <p className={classNames('lume-code', patientStyles.caseLensCode)} data-testid="lume-patient-code"><PrivacyBlur>{selected.code}</PrivacyBlur></p>
            </section>
            <section className={surface.island} aria-labelledby="lente-da-fare">
              <div className={surface.islandHeader}>
                <span className={surface.islandIcon} aria-hidden="true"><CalendarClock size={15} /></span>
                <h3 id="lente-da-fare">Da fare</h3>
              </div>
              <WorklistTodo todos={todos} patientId={selected.id} />
            </section>
          </aside>
        ) : null}
      </div>
    </div>
  );
}

export { IncaricoArea };
