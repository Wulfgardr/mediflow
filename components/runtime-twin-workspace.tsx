'use client';

/* WUL-676: one application frame; open record ids live only in the
   unlocked React session. The SecurityProvider unmounts this frame on lock. */
import { patientDisplayName } from '@/lib/patient-identity';
import { useEntryDraftMarker } from '@/hooks/use-entry-local-draft';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { Fragment, createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { Activity, BookOpen, CalendarDays, CircleDashed, ChevronDown, CircleHelp, ClipboardList, FolderOpen, Inbox, LockKeyhole, Moon, MoreHorizontal, PanelLeftClose, PanelLeftOpen, Settings2, Search, Sun, Users, X } from 'lucide-react';
import { db, type Patient } from '@/lib/db';
import { currentWorkspaceDestination, openPatientRecordId } from '@/lib/workspace-destination';
import { useLiveQuery } from '@/lib/live-query';
import { agentIncomingCountServerSnapshot, agentIncomingCountSnapshot, subscribeAgentIncomingCount } from '@/lib/agent-incoming-count';
import { useSecurity } from '@/components/security-provider';
import { useTheme } from '@/components/theme-provider';
import PrivacyBlur from '@/components/privacy-blur';
import { PrivacyModeToggle } from '@/components/privacy-mode-toggle';
import { useRuntimeTwinDesign } from '@/components/runtime-twin-design';
import { useToast } from '@/components/ui/toast-provider';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { TooltipLayer } from '@/components/ui/tooltip-layer';
import { tooltipProps } from '@/lib/ui/tooltip';
import { Kree8CommandCenter, type CommandCenterMode } from '@/components/kree8/kree8-command-center';
import styles from './runtime-twin-workspace.module.css';
import { PatientSheetMenu } from './patient-sheet-menu';
import { WorkspaceIntentLink } from './workspace-intent-link';
import { useExpiry } from '@/lib/hooks/effects/use-expiry';
import { recordUndoMs } from '@/lib/ui/clinical-tactile';

const destinations = [
  { href: '/?area=incarico', label: 'Pazienti', icon: Users },
  { href: '/?area=turno', label: 'Agenda', icon: CalendarDays },
  { href: '/?area=diario', label: 'Diario', icon: BookOpen },
  { href: '/da-decidere', label: 'Da decidere', icon: Inbox },
  { href: '/?area=repertori', label: 'Repertori', icon: FolderOpen },
  { href: '/analytics', label: 'Analisi', icon: Activity },
  { href: '/scales', label: 'Scale', icon: ClipboardList },
];

/* the mounted cockpit publishes its displayed area, including a
   profile-derived default. This is presentation state, never a URL command. */
type DirectoryReturn = { patientId: string; query: string; scope: 'ambulatorio' | 'network' | 'tutti'; list: 'attivi' | 'archivio'; restore: boolean };
const DirectoryReturnContext = createContext<{ current: DirectoryReturn | null } | null>(null);
export const useDirectoryReturn = () => useContext(DirectoryReturnContext);

function useWorkspaceRegistration<T>(publish: ((value: T | null) => void) | null, value: T | null) {
  useEffect(() => {
    publish?.(value);
    return () => publish?.(null);
  }, [publish, value]);
}

const WorkspaceAreaContext = createContext<((area: string | null) => void) | null>(null);
export function useRuntimeWorkspaceArea(area: string | null) {
  useWorkspaceRegistration(useContext(WorkspaceAreaContext), area);
}

type CommandHandler = (() => void) | null;
const WorkspaceCommandContext = createContext<((handler: CommandHandler) => void) | null>(null);
export function useRuntimeWorkspaceCommand(handler: CommandHandler) {
  const publish = useContext(WorkspaceCommandContext);
  useWorkspaceRegistration(publish, handler);
  return publish !== null && handler !== null;
}

type RecordCrumb = { id: string; proposals: number | undefined };
const RecordCrumbContext = createContext<((value: RecordCrumb | null) => void) | null>(null);
export function useRecordCrumb(id: string | undefined, proposals?: number) {
  const crumb = useMemo(() => id ? { id, proposals } : null, [id, proposals]);
  useWorkspaceRegistration(useContext(RecordCrumbContext), crumb);
}

type WorkspaceCrumb = { href: string; label: string };
const WorkspaceCrumbContext = createContext<((value: WorkspaceCrumb | null) => void) | null>(null);
export function useWorkspaceCrumb(href: string | undefined, label: string | undefined) {
  const crumb = useMemo(() => href && label ? { href, label } : null, [href, label]);
  useWorkspaceRegistration(useContext(WorkspaceCrumbContext), crumb);
}

function revealRecordTab(tab: HTMLElement) {
  const bar = tab.parentElement;
  if (!bar) return;
  const inset = parseFloat(getComputedStyle(bar).scrollPaddingInlineStart) || 0;
  const barBox = bar.getBoundingClientRect();
  const tabBox = tab.getBoundingClientRect();
  if (tabBox.left < barBox.left + inset) bar.scrollLeft -= barBox.left + inset - tabBox.left;
  else if (tabBox.right > barBox.right - inset) bar.scrollLeft += Math.min(tabBox.right - barBox.right + inset, tabBox.left - barBox.left - inset);
}

function keepActiveRecordInView(tab: HTMLSpanElement) {
  const observer = new ResizeObserver(() => revealRecordTab(tab));
  for (const node of [tab.parentElement, ...(tab.parentElement?.children ?? [])]) if (node) observer.observe(node);
  return () => observer.disconnect();
}

export function RuntimeTwinWorkspace({ children }: { children: ReactNode }) {
  const { enabled, composition, pendingForms, pendingVoice, discardPendingForms } = useRuntimeTwinDesign();
  const confirm = useConfirm();
  const { showToast } = useToast();
  const { lock, user } = useSecurity();
  const { theme, setTheme } = useTheme();
  const isDark = theme === 'dark';
  const desktop = useSyncExternalStore(watchRecordWidth, desktopRecord, serverRecordWidth);
  const incomingCount = useSyncExternalStore(subscribeAgentIncomingCount, agentIncomingCountSnapshot, agentIncomingCountServerSnapshot);
  const pathname = usePathname();
  const patientId = openPatientRecordId(pathname);
  const unifiedShell = desktop;
  const wideRecord = !!patientId && unifiedShell;
  const [opened, setOpened] = useState<string[]>([]);
  const [closed, setClosed] = useState<{ id: string; index: number; href: string | null } | null>(null);
  const [undoFocused, setUndoFocused] = useState(false);
  useExpiry(undoFocused ? null : closed, setClosed, recordUndoMs);
  function closeRecord(id: string) {
    const href = patientId === id ? window.location.pathname + window.location.search + window.location.hash : null;
    setClosed({ id, index: opened.indexOf(id), href });
    setUndoFocused(false);
    setOpened(current => current.filter(value => value !== id));
  }
  function restoreRecord() {
    if (!closed) return;
    setOpened(current => current.includes(closed.id) ? current
      : [...current.slice(0, closed.index), closed.id, ...current.slice(closed.index)]);
    setClosed(null);
  }
  const [area, setArea] = useState<string | null>(null);
  const [openCommands, setOpenCommands] = useState<CommandHandler>(null);
  const [shellPalette, setShellPalette] = useState<CommandCenterMode>(null);
  const registerCommand = useCallback((handler: CommandHandler) => setOpenCommands(() => handler), []);
  const currentDestinationHref = currentWorkspaceDestination(pathname, area);
  const activeDestination = destinations.find(({ href }) => href === currentDestinationHref)
    ?? (currentDestinationHref === '/settings'
      ? { href: '/settings', label: 'Impostazioni' }
      : destinations[0]);
  const [recordLabel, setRecordLabel] = useState<RecordCrumb | null>(null);
  const [pageCrumb, setPageCrumb] = useState<WorkspaceCrumb | null>(null);
  const [scrolledRecord, setScrolledRecord] = useState<string | null>(null);
  const currentRecord = recordLabel?.id === patientId ? recordLabel : null;
  const operator = user?.displayName?.trim() || user?.username || '';
  const triggerCommandPalette = () => {
    if (openCommands) openCommands();
    else setShellPalette('commands');
  };
  useEffect(() => {
    const onKeyDown = (event: KeyboardEvent) => {
      if (event.defaultPrevented || event.isComposing || event.repeat) return;
      const inEditable = event.target instanceof HTMLElement && (event.target.isContentEditable || Boolean(event.target.closest('input, textarea, select, [role="dialog"]')));
      if (inEditable) return;
      if (!pathname.startsWith('/settings') && !openCommands && (event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === 'k') {
        event.preventDefault();
        setShellPalette('commands');
        return;
      }
      if (!openCommands && !event.metaKey && !event.ctrlKey && !event.altKey && event.key === '?') {
        event.preventDefault();
        setShellPalette('help');
        return;
      }
      if (!patientId || event.metaKey || event.ctrlKey || event.altKey) return;
      const lower = event.key.toLowerCase();
      if (lower === 'n') {
        const surface = document.querySelector<HTMLElement>('textarea[aria-label="Scrivi la visita"], [data-testid="lume-editor-workflow"] [contenteditable="true"]');
        if (surface) {
          event.preventDefault();
          surface.focus();
          surface.click();
        }
      } else if (lower === 't') {
        event.preventDefault();
        if (window.location.hash === '#nuova-terapia') {
          document.getElementById('nuova-terapia')?.focus();
        } else {
          window.location.hash = 'nuova-terapia';
        }
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [openCommands, pathname, patientId]);
  const directoryReturn = useRef<DirectoryReturn | null>(null);
  const [railOpen, setRailOpen] = useState(true);
  const [mobileMoreOpen, setMobileMoreOpen] = useState(false);
  const currentInMore = currentDestinationHref !== null && !destinations.slice(0, 3).some(({ href }) => href === currentDestinationHref);
  const exitAttempt = useRef<{ approved: HTMLAnchorElement | null; asking: boolean }>({ approved: null, asking: false });
  useEffect(() => {
    if (!enabled || !pendingForms) return;
    const exit = exitAttempt.current;
    const leave = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    const history = pendingVoice && 'navigation' in window && window.navigation instanceof EventTarget ? window.navigation : null;
    const traverse = (event: Event) => {
      if (!event.cancelable || !('navigationType' in event) || event.navigationType !== 'traverse') return;
      event.preventDefault();
      showToast({ tone: 'warning', title: 'Completa o scarta la registrazione prima di cambiare pagina.' });
    };
    const navigate = (event: MouseEvent) => {
      const anchor = event.target instanceof Element ? event.target.closest('a') : null;
      if (!anchor || event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || anchor.target === '_blank' || anchor.hasAttribute('download')) return;
      if (exit.approved === anchor) { exit.approved = null; return; }
      const destination = new URL(anchor.href, window.location.href);
      const current = new URL(window.location.href);
      if (destination.origin !== current.origin || (destination.pathname === current.pathname && destination.search === current.search && !anchor.hasAttribute('data-closes-form'))) return;
      event.preventDefault(); event.stopImmediatePropagation();
      if (exit.asking) return;
      exit.asking = true;
      const originHref = window.location.href;
      const stillHere = () => anchor.isConnected && window.location.href === originHref;
      void confirm(pendingVoice
        ? { title: 'Scartare la registrazione?', message: 'Se esci, perderai la trascrizione e le modifiche non salvate.', confirmLabel: 'Scarta ed esci', cancelLabel: 'Resta', tone: 'danger' }
        : { title: 'Lasciare la compilazione?', message: 'È aperta una compilazione. Le modifiche non salvate andranno perse.', confirmLabel: 'Esci senza salvare', cancelLabel: 'Continua la compilazione', tone: 'danger' }).then(async result => {
        try {
          if (result.confirmed && stillHere()) {
            await discardPendingForms();
            if (stillHere()) { exit.approved = anchor; anchor.click(); exit.approved = null; }
          }
        } catch {
          showToast({ tone: 'error', title: 'Bozza non eliminata. La compilazione resta aperta.' });
        } finally { exit.asking = false; }
      });
    };
    document.addEventListener('click', navigate, true);
    window.addEventListener('beforeunload', leave);
    history?.addEventListener('navigate', traverse);
    return () => {
      document.removeEventListener('click', navigate, true);
      window.removeEventListener('beforeunload', leave);
      history?.removeEventListener('navigate', traverse);
    };
  }, [enabled, pendingForms, pendingVoice, confirm, discardPendingForms, showToast]);
  useEffect(() => {
    if (patientId) setOpened(current => current.includes(patientId) ? current : [...current, patientId]);
  }, [patientId]);
  const key = opened.join('|');
  const openedCacheRef = useRef<{ key: string; map: Map<string, Patient> }>({ key: '', map: new Map() });
  const records = useLiveQuery(async () => {
    const ids = key.split('|').filter(Boolean);
    if (ids.length === 0) return [];
    const cache = openedCacheRef.current;
    const isInvalidation = cache.key === key;
    if (isInvalidation) cache.map.clear();
    const missing = ids.filter(id => !cache.map.has(id));
    if (missing.length > 0) {
      const loaded = await Promise.all(missing.map(id => db.patients.get(id)));
      for (const patient of loaded) if (patient) cache.map.set(patient.id, patient);
    }
    cache.key = key;
    return ids.map(id => cache.map.get(id)).filter((patient): patient is Patient => Boolean(patient));
  }, [key], [], ['patients']) ?? [];

  const railToggle = (
    <button type="button" className={styles.iconButton} aria-label={railOpen ? 'Riduci navigazione' : 'Espandi navigazione'} aria-expanded={railOpen} {...tooltipProps(railOpen ? 'Riduci la barra laterale' : 'Espandi la barra laterale')} onClick={() => setRailOpen(value => !value)}>
            {railOpen ? <PanelLeftClose size={18} aria-hidden /> : <PanelLeftOpen size={18} aria-hidden />}
          </button>
  );
  const pageCrumbLink = pageCrumb ? <Link prefetch={false} className={styles.pageCrumb} href={pageCrumb.href}>{pageCrumb.label}</Link> : null;
  const workspaceBar = (
    <header className={styles.workspaceBar}>
          {!unifiedShell ? railToggle : null}
          <nav className={styles.openRecords} aria-label="Cartelle aperte">
            <WorkspaceIntentLink className={styles.directoryTab} href={activeDestination.href} aria-label={activeDestination.label} aria-current={!patientId && currentDestinationHref !== null ? 'page' : undefined}>{activeDestination.label}</WorkspaceIntentLink>
            {records.filter(patient => opened.includes(patient.id)).map((patient, index) => <span className={styles.recordTab} key={patient.id} data-active={patient.id === patientId} ref={patient.id === patientId ? keepActiveRecordInView : undefined}>
              <WorkspaceIntentLink href={`/patients/${patient.id}/modules`} aria-current={patient.id === patientId ? 'page' : undefined}><span><PrivacyBlur>{patientDisplayName(patient)}</PrivacyBlur></span><DraftMarker patientId={patient.id} /></WorkspaceIntentLink>
              {patient.id === patientId ? pageCrumbLink : null}
              {patient.id === patientId ? <WorkspaceIntentLink href="/?area=incarico" aria-label={`Chiudi cartella ${index + 1}`} {...tooltipProps('Chiudi questa scheda dalla barra in alto')} onNavigate={() => closeRecord(patient.id)}><X size={13} aria-hidden /></WorkspaceIntentLink>
                : <button type="button" aria-label={`Chiudi cartella ${index + 1}`} {...tooltipProps('Chiudi questa scheda dalla barra in alto')} onClick={() => closeRecord(patient.id)}><X size={13} aria-hidden /></button>}
            </span>)}
            {records.some(patient => patient.id === patientId) ? null : pageCrumbLink}
          </nav>
          {closed && !opened.includes(closed.id) ? <div className={styles.undoClose} onFocus={() => setUndoFocused(true)} onBlur={() => setUndoFocused(false)}>
            <span role="status">Cartella chiusa</span>
            {closed.href ? <Link prefetch={false} className="mf-button-text" href={closed.href} onNavigate={restoreRecord}>Annulla</Link>
              : <button type="button" className="mf-button-text" onClick={restoreRecord}>Annulla</button>}
          </div> : null}
          {!unifiedShell ? <PrivacyModeToggle className={styles.privacy} /> : null}
        </header>
  );

  return (
    <RecordCrumbContext.Provider value={setRecordLabel}>
    <WorkspaceCrumbContext.Provider value={setPageCrumb}>
    <WorkspaceAreaContext.Provider value={setArea}>
    <WorkspaceCommandContext.Provider value={registerCommand}>
    <DirectoryReturnContext.Provider value={directoryReturn}>
    <div className={styles.workspace} data-twin-workspace data-active="true" data-unified-shell="true" data-patient-record={!!patientId} data-composition={composition} data-rail-open={railOpen}>
      <aside className={styles.rail} aria-label="MediFlow">
        <WorkspaceIntentLink href="/?area=incarico" className={styles.brand} aria-label="MediFlow"><span className={styles.recordBrand} aria-hidden="true"><i /><i /><i /></span><strong>MediFlow<span className={styles.brandPoint} aria-hidden="true">.</span></strong></WorkspaceIntentLink>
        <button type="button" onClick={triggerCommandPalette} className={styles.recordSearch} aria-label="Cerca pazienti e comandi" {...tooltipProps('Cerca pazienti, sezioni o comandi', '⌘K')}>
          <Search size={15} aria-hidden /><span>Cerca</span><kbd>⌘K</kbd>
        </button>
        <nav aria-label="Navigazione principale" className={styles.navigation}>
          {destinations.map(({ href, label, icon: Icon }, index) => <Fragment key={href}>
            {(index === 0 || index === 4) ? <span className={styles.railGroup}>{index === 0 ? 'Lavoro' : 'Archivio'}</span> : null}
            <WorkspaceIntentLink key={href} href={href} className={index > 2 ? styles.secondaryDestination : undefined} aria-label={label} {...(railOpen ? {} : tooltipProps(label))} aria-current={currentDestinationHref === href ? 'page' : undefined}><Icon size={17} aria-hidden /><span>{label}</span>{href === '/da-decidere' && incomingCount > 0 ? <small>{incomingCount}</small> : null}</WorkspaceIntentLink></Fragment>)}
          {patientId ? <div className={styles.proposalNav}>
            <span className={styles.railGroup}>Proposte del modello</span>
            <Link prefetch={false} href={`/patients/${patientId}/modules#patient-insight`} {...tooltipProps('Apri il Quadro paziente proposto dal modello')}>
              <CircleDashed size={15} aria-hidden /><span>Quadro paziente</span>
              {currentRecord?.proposals ? <small>{currentRecord.proposals}</small> : null}
            </Link>
          </div> : null}
          <details className={styles.mobileMore} onToggle={event => setMobileMoreOpen(event.currentTarget.open)} onKeyDown={event => { if (event.key === 'Escape') { event.currentTarget.open = false; event.currentTarget.querySelector('summary')?.focus(); } }}>
            <summary aria-current={currentInMore && !mobileMoreOpen ? 'page' : undefined} aria-label={['Altro', ...(incomingCount > 0 ? [`${incomingCount} in Da decidere`] : []), ...(currentDestinationHref === '/settings' ? ['Impostazioni'] : [])].join(' · ')}><MoreHorizontal size={20} aria-hidden /><span>Altro{incomingCount > 0 && <small className={styles.moreCount}>{incomingCount}</small>}</span></summary>
            <div className={styles.mobileMenu} onClick={event => { if (event.target instanceof Element && event.target.closest('a, button')) event.currentTarget.closest('details')?.removeAttribute('open'); }}>
              {destinations.slice(3).map(({ href, label, icon: Icon }) => <WorkspaceIntentLink href={href} key={href} aria-current={currentDestinationHref === href ? 'page' : undefined}><Icon size={18} aria-hidden /><span>{label}</span>{href === '/da-decidere' && incomingCount > 0 && <small>{incomingCount}</small>}</WorkspaceIntentLink>)}
              <button type="button" onClick={event => {
                event.currentTarget.closest('details')?.querySelector('summary')?.focus();
                if (openCommands) openCommands();
                else setShellPalette('help');
              }}><CircleHelp size={18} aria-hidden /><span>Comandi e aiuto</span></button>
              <WorkspaceIntentLink href="/settings" aria-current={currentDestinationHref === '/settings' ? 'page' : undefined}><Settings2 size={18} aria-hidden /><span>Impostazioni</span></WorkspaceIntentLink>
              <button type="button" onClick={lock}><LockKeyhole size={18} aria-hidden /><span>Blocca</span></button>
            </div>
          </details>
        </nav>
        <div className={styles.railBottom}>
          <div className={styles.railTools}>
            <WorkspaceIntentLink href="/settings" aria-label="Impostazioni" {...(railOpen ? {} : tooltipProps('Impostazioni'))} aria-current={currentDestinationHref === '/settings' ? 'page' : undefined}><Settings2 size={17} aria-hidden /><span>Impostazioni</span></WorkspaceIntentLink>
            {unifiedShell ? <>{railToggle}
              <button type="button" className={styles.iconButton} onClick={() => setShellPalette('help')} aria-label="Aiuto e scorciatoie" {...tooltipProps('Mostra le scorciatoie da tastiera', '?')}><CircleHelp size={15} aria-hidden /></button>
              <PrivacyModeToggle className={styles.privacy} />
              <button type="button" className={styles.iconButton} onClick={lock} aria-label="Blocca" {...tooltipProps('Blocca la sessione con il PIN')}><LockKeyhole size={15} aria-hidden /></button>
            </> : null}
          </div>
          <div className={styles.account} data-identified={unifiedShell && !!operator}>
            {operator ? <><span className={styles.initials} aria-hidden="true">{operator.split(/\s+/).filter(Boolean).slice(-2).map(part => part[0]).join('').toLocaleUpperCase('it-IT')}</span>
              <div className={styles.operator}><span>{operator}</span>{user?.ambulatoryName ? <small>{user.ambulatoryName}</small> : null}</div></> : null}
            {unifiedShell ? <button type="button" className={styles.themeButton} aria-label="Cambia tema" {...tooltipProps(isDark ? 'Passa al tema chiaro Giorno' : 'Passa al tema scuro Grafite')} onClick={() => setTheme(document.documentElement.classList.contains('dark') ? 'light' : 'dark')}><Moon className={styles.toDark} size={15} aria-hidden /><Sun className={styles.toLight} size={15} aria-hidden /></button>
              : <button type="button" onClick={lock} aria-label="Blocca" {...tooltipProps('Blocca la sessione con il PIN')}><LockKeyhole size={17} aria-hidden /><span>Blocca</span></button>}
          </div>
        </div>
      </aside>
      <div className={styles.workarea} data-scrolled-record={!!currentRecord && currentRecord.id === scrolledRecord && wideRecord}>
        {workspaceBar}
        <div className={styles.page} onScroll={wideRecord && currentRecord ? event => {
          const page = event.currentTarget;
          const heading = page.querySelector('main > header h1');
          const tabs = page.previousElementSibling;
          const pastHeading = page.scrollTop > 0 && heading && tabs && heading.getBoundingClientRect().bottom <= tabs.getBoundingClientRect().bottom;
          setScrolledRecord(pastHeading ? patientId : null);
        } : undefined}>{children}</div>
      </div>
      <TooltipLayer />
      <Kree8CommandCenter
        mode={shellPalette}
        onClose={() => setShellPalette(null)}
        onShowHelp={() => setShellPalette('help')}
        patientId={patientId ?? undefined}
      />
    </div>
    </DirectoryReturnContext.Provider>
    </WorkspaceCommandContext.Provider>
    </WorkspaceAreaContext.Provider>
    </WorkspaceCrumbContext.Provider>
    </RecordCrumbContext.Provider>
  );
}

function DraftMarker({ patientId }: { patientId: string }) {
  return useEntryDraftMarker(patientId) ? <span className={styles.draftMarker} aria-label="Bozza conservata" {...tooltipProps('Voce in bozza non ancora registrata in cartella')}>●</span> : null;
}

const widePatientDestinations = ['#quadro', '#diario', '#terapie', '#documenti', '#parametri', '#follow-up'];
const compactPatientDestinations = ['#quadro', '#diario', '#terapie', '#documenti'];
const desktopRecordWidth = '(min-width: 1001px)';
const desktopRecord = () => window.matchMedia(desktopRecordWidth).matches;
function watchRecordWidth(notify: () => void) {
  const media = window.matchMedia(desktopRecordWidth);
  media.addEventListener('change', notify);
  return () => media.removeEventListener('change', notify);
}
const serverRecordWidth = () => false;
const patientTabLabels: Record<string, string> = { '#quadro': 'Riepilogo', '#parametri': 'Parametri', '#follow-up': 'Controlli' };

function elapsedSince(date: Date, today: Date) {
  const civilDay = (day: Date) => Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  const days = Math.round((civilDay(today) - civilDay(date)) / 86_400_000);
  return days <= 0 ? 'oggi' : days === 1 ? 'ieri' : `${days} giorni fa`;
}

export function RuntimeTwinPatientNavigation({ items, active, lastVisit, today }: {
  items: readonly { href: string; label: string; meta?: string }[];
  active: string;
  lastVisit?: { date: Date; author?: string };
  today?: Date;
}) {
  const wide = useSyncExternalStore(watchRecordWidth, desktopRecord, serverRecordWidth);
  const patientPrimaryDestinations = wide ? widePatientDestinations : compactPatientDestinations;
  const primary = patientPrimaryDestinations.flatMap(href => items.filter(item => item.href === href));
  const secondary = items.filter(item => !patientPrimaryDestinations.includes(item.href));
  const activeSecondary = secondary.find(item => item.href === `#${active}`);
  const attentionCount = secondary.find(item => item.href === '#attenzione')?.meta?.match(/^\d+/)?.[0];
  return <nav className={styles.patientNavigation} aria-label="Sezioni della vista">
    <div className={styles.segment}>
      {primary.map(item => {
        const count = item.meta?.match(/^\d+/)?.[0];
        const label = patientTabLabels[item.href] ?? item.label;
        const metaTip = item.meta && item.meta.toLocaleLowerCase('it-IT') !== label.toLocaleLowerCase('it-IT') ? item.meta : undefined;
        return <a key={item.href} href={item.href} {...tooltipProps(metaTip)} aria-description={metaTip} aria-current={active === item.href.slice(1) ? 'location' : undefined}>{label}{count && count !== '0' ? <span>{count}</span> : null}</a>;
      })}
      <PatientSheetMenu label="Altre sezioni della cartella" className={styles.moreSections} navigationGrace
        trigger={props => <button {...props} aria-label="Altro" {...tooltipProps('Apri le altre sezioni della cartella')} aria-current={!props['aria-expanded'] && Boolean(activeSecondary) ? 'location' : undefined}><span>{activeSecondary ? `Altro · ${activeSecondary.label}` : 'Altro'}</span>{attentionCount && attentionCount !== '0' ? <small className={styles.attentionBadge}>{attentionCount}</small> : null}<ChevronDown size={14} aria-hidden /></button>}>
        {secondary.map(item => <a key={item.href} href={item.href} role="menuitem" tabIndex={-1} className="mf-popover-row"
          aria-current={active === item.href.slice(1) ? 'location' : undefined}><span>{item.label}</span>{item.meta !== undefined ? <small>{item.meta}</small> : null}</a>)}
      </PatientSheetMenu>
    </div>
    {lastVisit ? <small className={styles.lastVisit}>Ultima visita <time dateTime={lastVisit.date.toISOString()}>{lastVisit.date.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' })}</time>{today ? <> · <span>{elapsedSince(lastVisit.date, today)}</span></> : null}{lastVisit.author ? <> · <PrivacyBlur>{lastVisit.author}</PrivacyBlur></> : null}</small> : null}
  </nav>;
}
