'use client';


import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { useEffect, useId, useRef, useState, type ReactNode } from 'react';
import { ArrowLeft, ChevronRight, type LucideIcon } from 'lucide-react';

// WUL-297: Privacy Mode is always reachable from the workspace header.
import PrivacyBlur from '@/components/privacy-blur';
import { PrivacyModeToggle } from '@/components/privacy-mode-toggle';
import { RuntimeTwinFolderContext, useRuntimeTwinDesign } from '@/components/runtime-twin-design';
import styles from './kree8-workspace-shell.module.css';
import { RuntimeTwinPatientNavigation, useRecordCrumb, useWorkspaceCrumb } from '@/components/runtime-twin-workspace';
import { PageHeader } from '@/components/ui/page-header';
import { openPatientRecordId } from '@/lib/workspace-destination';
import { RecordToolbar } from '@/components/record-toolbar';
import twin from './twin-patient-shell.module.css';
import layout from '@/components/ink-layout.module.css';
import sectionRecipe from '@/components/ink-section.module.css';
import { PatientHeaderAllergies, PatientHeaderIdentity, type PatientHeaderDetails } from '@/components/patient-header-identity';

export type Kree8WorkspaceNavItem = {
  href: string;
  label: string;
  meta?: string;
};

/* WUL-560 L7A: the group vocabulary is closed here; callers may only
   bind existing sections in the separate mapping packet. */
export const KREE8_CLINICAL_RAIL_GROUPS = [
  { id: 'quadro-decisioni', label: 'Quadro e decisioni' },
  { id: 'terapie-prescrizioni', label: 'Terapie e prescrizioni' },
  { id: 'documenti-prove', label: 'Documenti e prove' },
  { id: 'diario-follow-up', label: 'Diario e follow-up' },
] as const;

type Kree8ClinicalRailDefinition = typeof KREE8_CLINICAL_RAIL_GROUPS;
export type Kree8WorkspaceNavGroups = readonly [
  Kree8ClinicalRailDefinition[0] & { items: readonly Kree8WorkspaceNavItem[] },
  Kree8ClinicalRailDefinition[1] & { items: readonly Kree8WorkspaceNavItem[] },
  Kree8ClinicalRailDefinition[2] & { items: readonly Kree8WorkspaceNavItem[] },
  Kree8ClinicalRailDefinition[3] & { items: readonly Kree8WorkspaceNavItem[] },
];

type Kree8WorkspaceShellProps = {
  variant?: 'default' | 'clinical' | 'overview';
  writing?: boolean;
  eyebrow?: string;
  title: string;
  parent?: { href: string; label: string };
  patientLabel?: string;
  patientAtoms?: string[];
  patientDetails?: PatientHeaderDetails;
  recordVisit?: { id: string; reference?: { date: Date; author?: string }; today: Date; proposals?: number };
  prescriptionAction?: ReactNode;
  navItems?: Kree8WorkspaceNavItem[];
  navigationClassName?: string;
  navGroups?: Kree8WorkspaceNavGroups;
  primaryAction?: { href: string; label: string; icon: LucideIcon };
  headerActions?: ReactNode;
  children: ReactNode;
};

function samePageLinkHash(event: MouseEvent): string | null {
  if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return null;
  const link = event.target instanceof Element ? event.target.closest('a') : null;
  if (!link || (link.target && link.target !== '_self') || link.hasAttribute('download')) return null;
  const url = new URL(link.href, window.location.href);
  if (url.origin !== window.location.origin || url.pathname !== window.location.pathname || url.search !== window.location.search) return null;
  return url.hash;
}

export function Kree8WorkspaceShell({
  variant = 'default',
  writing = false,
  eyebrow,
  title,
  parent,
  patientLabel,
  patientAtoms = [],
  patientDetails,
  recordVisit,
  prescriptionAction,
  navItems = [],
  navigationClassName,
  navGroups,
  primaryAction,
  headerActions,
  children,
}: Kree8WorkspaceShellProps) {
  const isClinical = variant === 'clinical';
  /* WUL-UIUX: scrollspy. Su una Scheda lunga la rail evidenzia la sezione
     in vista (aria-current) cosi non si perde l'orientamento. */
  const [activeHref, setActiveHref] = useState<string | null>(null);
  /* WUL-55 F2c: mirror durevole di activeHref; ogni generazione dell'effetto
     (una per navKey) rilegge currentHref da qui, cosi un cambio navKey azzera un
     aria-current stantio invece di ereditarlo. */
  const activeHrefRef = useRef<string | null>(null);
  const rootRef = useRef<HTMLDivElement>(null);
  const patientTitleRef = useRef<HTMLHeadingElement>(null);
  const patientFocusPathRef = useRef<string | null>(null);
  const pathname = usePathname();
  const railId = useId();
  const [openGroups, setOpenGroups] = useState<Partial<Record<Kree8ClinicalRailDefinition[number]['id'], boolean>>>({
    'quadro-decisioni': true,
  });
  const renderedNavItems = navGroups ? navGroups.flatMap((group) => group.items) : navItems;
  const navKey = renderedNavItems.map((item) => item.href).join('|');
  const PrimaryActionIcon = primaryAction?.icon;
  const { proposal, composition, pendingForms } = useRuntimeTwinDesign();
  /* analysis/catalog navigation tracks position without reshaping data. */
  const overviewMode = variant === 'overview' && proposal;
  const [folderSection, setFolderSection] = useState('quadro');
  const [folderNavOpen, setFolderNavOpen] = useState(false);
  const folderToggleRef = useRef<HTMLButtonElement>(null);
  const folderMode = isClinical && proposal;
  const visibleFolder = folderMode ? (writing ? 'quadro' : folderSection) : undefined;
  const visit = recordVisit?.reference;
  const civilDay = (day: Date) => Date.UTC(day.getFullYear(), day.getMonth(), day.getDate());
  const elapsed = visit && recordVisit ? (civilDay(recordVisit.today) - civilDay(visit.date)) / 86_400_000 : undefined;
  const breadcrumb = elapsed === undefined ? 'Scheda paziente' : elapsed === 0 ? 'Visita di oggi'
    : elapsed === 1 ? 'Ritorno dopo un giorno' : `Ritorno dopo ${elapsed} giorni`;
  const titledRecordId = !isClinical && patientLabel ? openPatientRecordId(pathname) ?? undefined : undefined;
  useRecordCrumb(folderMode ? recordVisit?.id : titledRecordId, folderMode ? breadcrumb : 'Scheda paziente', folderMode ? recordVisit?.proposals : undefined);
  useWorkspaceCrumb(isClinical ? undefined : parent?.href, parent?.label);

  /* a patient route may unmount the invoking control before the title
     mounts. Treat only body or that detached control as unowned focus, once per
     destination pathname; a connected control always retains the user's focus. */
  useEffect(() => {
    if (!isClinical || patientFocusPathRef.current === pathname) return;
    const active = document.activeElement;
    if (active instanceof HTMLElement && active !== document.body && active.isConnected) {
      patientFocusPathRef.current = pathname;
      return;
    }
    const title = patientTitleRef.current;
    if (!title) return;
    patientFocusPathRef.current = pathname;
    title.focus({ preventScroll: true });
  }, [isClinical, pathname]);

  /* WUL-678: resolve deep links within this patient, select their real
     section, then reveal and focus the requested disclosure. Never run its action. */
  useEffect(() => {
    const root = rootRef.current;
    if (!isClinical || !root || !navKey) return;
    const sections = navKey.split('|').filter(Boolean);
    let frame = 0;
    let deferredArrival: MutationObserver | null = null;
    const reveal = (target: HTMLElement, initiatingFocus: Element | null) => {
      frame = requestAnimationFrame(() => {
        if (!target.isConnected) return;
        // In the original scrolling layout, a containing section may be folded.
        const pane = target.closest<HTMLElement>('[data-folder-pane]');
        const toggle = pane?.querySelector<HTMLButtonElement>(':scope > h3 > button[aria-expanded="false"]');
        toggle?.click();
        for (let node: HTMLElement | null = target; node && node !== root; node = node.parentElement) {
          if (node instanceof HTMLDetailsElement) node.open = true;
          if (node.matches('[data-disclosure]')) node.querySelector<HTMLButtonElement>(':scope > div > [data-disclosure-control][aria-expanded="false"], :scope > div > h3 > [data-disclosure-control][aria-expanded="false"]')?.click();
        }
        frame = requestAnimationFrame(() => {
          if (!target.isConnected) return;
          // A later keyboard/pointer choice wins over this deferred focus pass.
          const active = document.activeElement;
          if (active instanceof HTMLElement && (
            active.matches('input, textarea, select, [role="textbox"], [role="combobox"]')
            || active.isContentEditable
          )) return;
          if (active !== initiatingFocus && active !== document.body) return;
          // a routed record has already placed its heading as the
          // destination. Keep that one-time transfer while still revealing the
          // requested section; later in-page hash navigation keeps its target focus.
          if (patientFocusPathRef.current === pathname && active === patientTitleRef.current) {
            target.scrollIntoView({ block: 'nearest' });
            return;
          }
          const control = target.matches('[data-disclosure]')
            ? target.querySelector<HTMLElement>('[data-disclosure-control]')
            : target instanceof HTMLDetailsElement
            ? target.querySelector<HTMLElement>('button:not([disabled]), a[href], input:not([disabled])') ?? target.querySelector<HTMLElement>('summary')
            : target.querySelector<HTMLElement>('h2, h3');
          const focusTarget = control ?? target;
          if (!focusTarget.matches('button, a, input, summary, [tabindex]')) focusTarget.tabIndex = -1;
          focusTarget.focus({ preventScroll: true });
          target.scrollIntoView({ block: 'nearest' });
        });
      });
    };
    const select = (href: string) => {
      cancelAnimationFrame(frame);
      deferredArrival?.disconnect();
      const anchor = href.startsWith('#') && href.length > 1 ? href.slice(1) : null;
      const findTarget = () => anchor ? root.querySelector<HTMLElement>(`#${CSS.escape(anchor)}`) : null;
      const target = findTarget();
      const deferred = target || !anchor ? null : root.querySelector<HTMLElement>(`[data-deferred-anchors~="${CSS.escape(anchor)}"]`);
      const section = sections.includes(href) ? href.slice(1)
        : (target ?? deferred)?.closest<HTMLElement>(sections.map((item) => `#${CSS.escape(item.slice(1))}`).join(','))?.id;
      if (folderMode) {
        setFolderSection(section ?? 'quadro');
        setFolderNavOpen(false);
      }
      if (!section) return;
      const initiatingFocus = document.activeElement;
      if (target) {
        reveal(target, initiatingFocus);
        return;
      }
      if (!deferred) return;
      deferred.closest<HTMLElement>('[data-folder-pane]')?.querySelector<HTMLButtonElement>(':scope > h3 > button[aria-expanded="false"]')?.click();
      const observer = new MutationObserver(() => {
        const arrived = findTarget();
        if (!arrived) return;
        observer.disconnect();
        if (window.location.hash === href) window.location.replace(window.location.href);
        reveal(arrived, initiatingFocus);
      });
      deferredArrival = observer;
      observer.observe(root, { childList: true, subtree: true });
    };
    const selectFromHash = () => select(window.location.hash);
    // Reopening a closed disclosure must also work when the URL hash is unchanged.
    const selectFromLink = (event: MouseEvent) => {
      const hash = samePageLinkHash(event);
      if (hash) select(hash);
    };
    selectFromHash();
    window.addEventListener('hashchange', selectFromHash);
    root.addEventListener('click', selectFromLink);
    return () => {
      cancelAnimationFrame(frame);
      deferredArrival?.disconnect();
      window.removeEventListener('hashchange', selectFromHash);
      root.removeEventListener('click', selectFromLink);
    };
  }, [isClinical, folderMode, navKey, composition, pathname, writing]);

  /* Lume focal locus + scrollspy (WUL-55, F2c). Un solo effetto governa la vita
     dei bersagli: li scopre nel DOM dentro QUESTO guscio (querySelector sul ref,
     mai document-global, cosi due cockpit non si contendono lo stesso id), li
     ri-lega quando compaiono in ritardo (percorso Analytics: la rail monta con
     ANALYTICS_NAV_ITEMS prima che esistano #popolazione/#indicatori) o quando un
     nodo con lo stesso id viene sostituito, e sposta [data-lume-focus] sul nodo
     vivo azzerando ogni stato stantio. La rail tiene aria-current come feedback
     di navigazione, non una seconda superficie focale (01-lingua ss.1-3). */
  useEffect(() => {
    const root = rootRef.current;
    if (!root) return;
    const hashHrefs = (navKey ? navKey.split('|') : []).filter((href) => href.startsWith('#'));

    let targets: Array<{ href: string; el: HTMLElement }> = [];
    let observer: IntersectionObserver | null = null;
    let focusEl: HTMLElement | null = null;
    /* Seme dal mirror, non da null: la prima risoluzione a vuoto dopo un cambio
       navKey confronta l'href stantio e lo azzera. */
    let currentHref = activeHrefRef.current;
    /* Guardia di generazione: il cleanup la alza e i callback tardivi obsoleti
       non scrivono piu lo stato. */
    let cancelled = false;
    const visible = new Set<HTMLElement>();
    const followsChosenDestination = !isClinical;
    let chosenHref: string | null = null;
    let arrivedHash: string | null = null;
    let holdsChosenPosition = false;

    /* Unico punto che muta lo stato posseduto: sposta il filo focale sul nodo
       vivo (mai un nodo staccato) e allinea la rail. */
    const commit = (href: string | null, el: HTMLElement | null) => {
      if (cancelled) return;
      /* La Scheda possiede già una sola superficie focale che contiene tutte le
         sezioni. Lo scrollspy aggiorna soltanto la posizione nella rail e non
         solleva una seconda superficie interna. */
      const nextFocusEl = isClinical || overviewMode ? null : el;
      if (nextFocusEl !== focusEl) {
        if (focusEl) {
          focusEl.removeAttribute('data-lume-focus');
          focusEl.classList.remove('lume-focal');
        }
        focusEl = nextFocusEl;
        if (focusEl) {
          focusEl.setAttribute('data-lume-focus', '');
          focusEl.classList.add('lume-focal');
        }
      }
      if (href !== currentHref) {
        currentHref = href;
        activeHrefRef.current = href;
        setActiveHref(href);
      }
    };

    const resolve = () =>
      hashHrefs
        .map((href) => {
          const el = root.querySelector<HTMLElement>(`#${CSS.escape(href.slice(1))}`);
          return el ? { href, el } : null;
        })
        .filter((entry): entry is { href: string; el: HTMLElement } => entry !== null);

    const isInWorkspaceViewport = (el: HTMLElement) => {
      const chromeBottom = root.querySelector(overviewMode ? 'nav' : 'header')?.getBoundingClientRect().bottom ?? 0;
      const rect = el.getBoundingClientRect();
      return rect.bottom > chromeBottom && rect.top < window.innerHeight;
    };

    /* Sezione attiva = quella piu in alto tra le visibili, cosi l'evidenziazione
       segue l'ordine visivo anche con le due colonne (DOM e rail divergono). */
    const pickActive = () => {
      const chosen = chosenHref ? targets.find((target) => target.href === chosenHref) : undefined;
      if (chosen && isInWorkspaceViewport(chosen.el)) {
        commit(chosen.href, chosen.el);
        return;
      }
      const observed = targets.filter((target) => visible.has(target.el) && isInWorkspaceViewport(target.el));
      /* The observer margin is intentionally narrower than the scrollable
         workspace. If a responsive rail moves every target outside that margin,
         or a scroll leaves a stale observer entry, use the same visible-document
         rule without introducing another viewport threshold. */
      const candidates = observed.length > 0
        ? observed
        : targets.filter((target) => isInWorkspaceViewport(target.el));
      if (candidates.length === 0) return;
      const topmost = candidates.reduce((best, target) =>
        target.el.getBoundingClientRect().top < best.el.getBoundingClientRect().top ? target : best,
      );
      commit(topmost.href, topmost.el);
    };

    const bind = () => {
      const next = resolve();
      const same =
        next.length === targets.length &&
        next.every((entry, i) => entry.el === targets[i].el && entry.href === targets[i].href);
      if (!same) {
        if (observer) observer.disconnect();
        visible.clear();
        targets = next;
        if (next.length === 0) {
          observer = null;
          commit(null, null);
          return;
        }
        observer = new IntersectionObserver(
          (entries) => {
            for (const entry of entries) {
              const el = entry.target as HTMLElement;
              if (entry.isIntersecting) visible.add(el);
              else visible.delete(el);
            }
            pickActive();
          },
          { rootMargin: '-120px 0px -65% 0px', threshold: [0, 0.25, 0.6] },
        );
        next.forEach((entry) => observer!.observe(entry.el));
      }
      /* Ri-ancora fuoco e rail sul nodo vivo dell'href attivo (sostituzione con
         stesso id) o lascia cadere lo stato se la sezione e sparita. */
      if (currentHref) {
        const live = next.find((entry) => entry.href === currentHref);
        commit(live ? live.href : null, live ? live.el : null);
      } else if (next.length > 0 && visible.size === 0 && focusEl === null) {
        /* The first observer delivery is asynchronous. A responsive
           rail can move every section below its root margin, leaving the
           workspace without a focal locus until the user scrolls. Seed the
           first declared destination; a visible observer target still
           replaces it through pickActive(). */
        commit(next[0].href, next[0].el);
      }
      const hash = window.location.hash;
      if (hash !== arrivedHash && next.some((entry) => entry.href === hash)) chooseDestination(hash);
      const held = holdsChosenPosition ? next.find((entry) => entry.href === chosenHref) : undefined;
      if (held) {
        held.el.scrollIntoView({ block: 'start' });
        pickActive();
      }
    };
    const chooseDestination = (hash: string) => {
      if (!followsChosenDestination || !hashHrefs.includes(hash)) return false;
      arrivedHash = hash;
      chosenHref = hash;
      holdsChosenPosition = true;
      return true;
    };
    const releaseChosenDestination = () => { chosenHref = null; holdsChosenPosition = false; };
    const onHashChange = () => {
      if (!followsChosenDestination) return;
      if (!chooseDestination(window.location.hash)) {
        arrivedHash = null;
        releaseChosenDestination();
      }
      pickActive();
    };
    const onDestinationClick = (event: MouseEvent) => {
      const hash = samePageLinkHash(event);
      if (hash && chooseDestination(hash)) requestAnimationFrame(() => { if (!cancelled) pickActive(); });
    };
    const onKey = (event: KeyboardEvent) => {
      holdsChosenPosition = false;
      if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End', ' '].includes(event.key)) releaseChosenDestination();
    };
    const onPress = (event: PointerEvent) => {
      holdsChosenPosition = false;
      const target = event.target;
      if (target instanceof HTMLElement && target.scrollHeight > target.clientHeight && event.offsetX >= target.clientWidth) releaseChosenDestination();
    };

    bind();
    window.addEventListener('hashchange', onHashChange);
    root.addEventListener('click', onDestinationClick);
    window.addEventListener('wheel', releaseChosenDestination, { passive: true, capture: true });
    window.addEventListener('touchmove', releaseChosenDestination, { passive: true, capture: true });
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('pointerdown', onPress, true);
    /* Scroll does not always cross the observer's reduced root margin. Capture
       the scroll phase so a section returned to the visible workspace can regain
       the focal locus without a timeout or layout-specific threshold. */
    const onScroll = () => pickActive();
    window.addEventListener('scroll', onScroll, true);
    /* DOM-aware, senza polling: il MutationObserver ri-lega quando i bersagli
       compaiono/spariscono/vengono sostituiti (solo childList, cosi setAttribute
       del filo non lo ritriggera). */
    const mo = new MutationObserver(() => bind());
    mo.observe(root, { childList: true, subtree: true });

    return () => {
      cancelled = true;
      mo.disconnect();
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('hashchange', onHashChange);
      root.removeEventListener('click', onDestinationClick);
      window.removeEventListener('wheel', releaseChosenDestination, true);
      window.removeEventListener('touchmove', releaseChosenDestination, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('pointerdown', onPress, true);
      if (observer) observer.disconnect();
      if (focusEl) {
        focusEl.removeAttribute('data-lume-focus');
        focusEl.classList.remove('lume-focal');
      }
    };
  }, [isClinical, overviewMode, navKey]);

  return (
    <RuntimeTwinFolderContext.Provider value={visibleFolder ?? null}>
    <div className={`${sectionRecipe.sections} ${folderMode ? twin.patientShell : `${styles.shell} ${isClinical ? styles.clinicalShell : ''} ${overviewMode ? styles.overviewShell : ''}`}`} ref={rootRef}>
      <main className={`${layout.container} ${folderMode ? twin.patientCanvas : `${styles.canvas} ${isClinical ? styles.clinicalCanvas : ''}`}`} data-writing={writing} data-folder-section={visibleFolder} data-record-page={proposal ? '' : undefined} data-testid={isClinical ? 'lume-scheda-scroll' : undefined}>
        {isClinical ? <header
          className={`${layout.plane} ${folderMode ? twin.patientHeader : `${styles.chrome} ${styles.clinicalChrome}`}`}
          data-testid="lume-scheda-header"
        >
          {folderMode ? <>
            {patientDetails ? <PatientHeaderIdentity name={title} details={patientDetails} titleRef={patientTitleRef} /> : <div className={twin.identity}>
              <h1 ref={patientTitleRef} tabIndex={-1} className="type-person"><PrivacyBlur>{title}</PrivacyBlur></h1>
              <p>{patientAtoms.slice(0, 2).map((atom, index) => <span key={atom}>{index > 0 ? ' · ' : ''}<PrivacyBlur>{atom}</PrivacyBlur></span>)}</p>
            </div>}
            <RecordToolbar label="Comandi della scheda" className={twin.actions}>
              {prescriptionAction}
              {primaryAction && PrimaryActionIcon ? <Link href={primaryAction.href} className={pendingForms ? 'mf-button-secondary' : 'mf-button-primary'}><PrimaryActionIcon size={16} aria-hidden />{primaryAction.label}</Link> : null}
              {headerActions}
            </RecordToolbar>
          </> : <>
          <div className={styles.chromeTopRow}>
            {parent ? <Link href={parent.href} className={styles.backButton} aria-label={parent.label} title={parent.label}>
              <ArrowLeft size={13} aria-hidden />
              <span className={styles.backButtonLabel}>{parent.label}</span>
            </Link> : null}
            <div className={styles.headerActionCluster} data-command-bar="testata">
              {!proposal ? <PrivacyModeToggle showLabel /> : null}
              {primaryAction && PrimaryActionIcon ? (
                <Link href={primaryAction.href} className={pendingForms ? 'mf-button-secondary' : 'mf-button-primary'}>
                  <PrimaryActionIcon size={14} aria-hidden="true" />
                  {primaryAction.label}
                </Link>
              ) : null}
              {headerActions}
            </div>
          </div>
          <div className={styles.clinicalIdentity}>
            <p className={styles.clinicalLabel}>{eyebrow}</p>
            <h1 ref={patientTitleRef} tabIndex={-1} className={`${styles.clinicalName} type-person`}><PrivacyBlur>{title}</PrivacyBlur></h1>
            <p className={`${styles.clinicalAtoms} lume-registro`} data-testid="lume-scheda-atoms">
              {patientAtoms.map((atom, index) => (
                <span key={`${atom}-${index}`} className={styles.clinicalAtomGroup}>
                  {index > 0 ? <span className={styles.clinicalDot} aria-hidden="true">·</span> : null}
                  <PrivacyBlur><span data-testid="lume-register-value">{atom}</span></PrivacyBlur>
                </span>
              ))}
            </p>
            {patientDetails ? <PatientHeaderAllergies details={patientDetails} /> : null}
          </div>
          </>}
        </header> : <div className={`${layout.plane} ${styles.pageChrome}`}>
          <PageHeader
            title={title}
            meta={patientLabel ? <span data-testid="lume-workspace-patient-label"><PrivacyBlur>{patientLabel}</PrivacyBlur></span> : undefined}
            details={patientDetails ? <PatientHeaderAllergies details={patientDetails} /> : undefined}
            actions={primaryAction || headerActions || !proposal ? <>
              {!proposal ? <PrivacyModeToggle showLabel /> : null}
              {primaryAction && PrimaryActionIcon ? <Link href={primaryAction.href} className="mf-button-primary"><PrimaryActionIcon size={14} aria-hidden="true" />{primaryAction.label}</Link> : null}
              {headerActions}
            </> : undefined}
          />
        </div>}

        {folderMode ? <RuntimeTwinPatientNavigation items={renderedNavItems} active={folderSection} lastVisit={visit} /> : renderedNavItems.length > 0 ? (
          <nav
            id={`${railId}-nav`}
            className={`${layout.plane} ${styles.sectionRail} ${navGroups ? styles.groupedSectionRail : ''} ${navigationClassName ?? ''}`}
            aria-label="Sezioni della vista"
            data-rail-mode={navGroups ? 'grouped' : 'unmapped'}
            data-folder-nav-open={folderNavOpen}
            onClick={(event) => {
              if (folderMode && folderNavOpen && (event.target as HTMLElement).closest('a')) {
                setFolderNavOpen(false);
                requestAnimationFrame(() => folderToggleRef.current?.focus());
              }
            }}
            onKeyDown={(event) => {
              if (folderMode && folderNavOpen && event.key === 'Escape') {
                setFolderNavOpen(false);
                requestAnimationFrame(() => folderToggleRef.current?.focus());
              }
            }}
          >
            {overviewMode ? <span className={styles.indexLabel}>In questa pagina</span> : null}
            {navGroups ? navGroups.map((group) => {
              const activeItem = group.items.find((item) => item.href === activeHref);
              const expanded = folderMode || openGroups[group.id] === true;
              const panelId = `${railId}-${group.id}`;
              return (
                <div className={styles.sectionGroup} key={group.id}>
                  {folderMode ? <div className={styles.folderGroupLabel}>{group.label}</div> : <button
                    type="button"
                    className={styles.sectionGroupButton}
                    aria-controls={panelId}
                    aria-expanded={expanded}
                    onClick={() => setOpenGroups((current) => ({ ...current, [group.id]: !expanded }))}
                  >
                    <span>{group.label}</span>
                    <ChevronRight className={styles.sectionGroupChevron} size={14} aria-hidden="true" />
                  </button>}
                  <ul id={panelId} className={styles.sectionGroupItems} hidden={!expanded}>
                    {group.items.map((item) => (
                      <li key={item.href}>
                        <a
                          href={item.href}
                          className={styles.sectionLink}
                          aria-current={expanded && item.href === (folderMode ? `#${folderSection}` : activeHref) ? 'location' : undefined}
                        >
                          <span>{item.label}</span>
                          {item.meta ? <small>{item.meta}</small> : null}
                        </a>
                      </li>
                    ))}
                  </ul>
                  {!expanded && activeItem ? (
                    <a href={activeItem.href} className={`${styles.sectionLink} ${styles.sectionActivePeek}`} aria-current="location">
                      <span>{activeItem.label}</span>
                      {activeItem.meta ? <small>{activeItem.meta}</small> : null}
                    </a>
                  ) : null}
                </div>
              );
            }) : navItems.map((item) => (
              <a
                key={item.href}
                href={item.href}
                className={styles.sectionLink}
                aria-current={item.href === activeHref ? 'location' : undefined}
              >
                <span data-label={item.label}>{item.label}</span>
                {item.meta ? <small>{item.meta}</small> : null}
              </a>
            ))}
          </nav>
        ) : null}

        <div key="workspace-body" className={`${layout.plane} ${folderMode ? twin.patientBody : `${styles.workspaceBody} ${isClinical ? styles.clinicalBody : ''}`}`} data-folder-section={visibleFolder}>
          {isClinical ? (
            <article
              className={folderMode ? twin.readingPane : styles.clinicalSurface}
              data-testid="lume-scheda-surface"
              data-lume-elevation={folderMode ? undefined : "focal"}
            >
              {children}
            </article>
          ) : children}
        </div>
      </main>
    </div>
    </RuntimeTwinFolderContext.Provider>
  );
}
