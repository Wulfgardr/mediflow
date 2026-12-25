'use client';

import { useTerritorialPacks } from '@/lib/territorial-pack-client';
import { useSissHandoff } from '@/hooks/use-siss-handoff';
import { SISS_ACTION_LIST } from '@/lib/siss-catalog';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import {
  Activity,
  CalendarClock,
  ChartNoAxesCombined,
  CircleHelp,
  CornerDownLeft,
  Database,
  ExternalLink,
  FileText,
  Inbox,
  Layers,
  Plus,
  Scale,
  Search,
  Settings,
  UserRound,
  Users,
  X,
} from 'lucide-react';

import { db, type PatientLookupRow } from '@/lib/db';
import { useLiveQueryState } from '@/lib/live-query';
import { patientDisplayName } from '@/lib/patient-identity';
import { beginPatientOpening } from '@/lib/patient-opening';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import type { AreaId } from './cockpit-shared';
import styles from './kree8-command-center.module.css';

type CommandCenterMode = 'commands' | 'help' | null;

type CommandItem = {
  id: string;
  label: string;
  hint: string;
  icon: typeof Search;
  href?: string;
  patientId?: string;
  group?: string;
  privateLabel?: boolean;
  run?: () => void;
};

const FOCUSABLE_SELECTOR =
  'button:not([disabled]), [href], input:not([disabled]), [tabindex]:not([tabindex="-1"])';

const SHORTCUTS = [
  ['⌘/Ctrl + K', 'Apri comandi e ricerca rapida'],
  ['?', 'Mostra questo elenco di scorciatoie'],
  ['/', 'Cerca subito nella lista pazienti'],
  ['↑/↓ oppure j/k', 'Scorri i pazienti nell’elenco'],
  ['Home / End', 'Vai al primo o all’ultimo paziente'],
  ['Page Up / Page Down', 'Avanza di una schermata'],
  ['Invio', 'Apri la scheda del paziente selezionato'],
  ['n', 'Scrivi una nuova voce clinica'],
  ['T', 'Apri le terapie e vai a Nuova terapia'],
  ['⌘/Ctrl + Invio', 'Rivedi e poi conferma la voce clinica'],
  ['⇧ + Invio', 'Crea scheda senza identificativo (da ricerca vuota)'],
  ['Esc', 'Chiudi menu, finestre o riepilogo'],
] as const;

const CHART_SECTIONS = [
  ['quadro', 'Riepilogo', 'Quadro stabile, cambiato e contesto'],
  ['diario', 'Diario', 'Voci cliniche della cartella'],
  ['terapie', 'Terapie', 'Terapie attive, sospese e concluse'],
  ['documenti', 'Documenti', 'Referti e allegati della scheda'],
  ['parametri', 'Parametri', 'Misure cliniche e andamenti'],
  ['follow-up', 'Controlli', 'Scadenze e controlli pianificati'],
  ['protesica', 'Protesica', 'Ausili e prescrizioni protesiche'],
  ['attenzione', 'Attenzione', 'Elementi da rivedere'],
  ['prestazioni', 'Prestazioni', 'Richieste, prenotazioni e referti'],
  ['timeline', 'Timeline', 'Eventi in ordine cronologico'],
  ['siss', 'SISS e FSE', 'Servizi regionali e dati da copiare'],
  ['scale', 'Scale', 'Scale cliniche somministrate'],
] as const;

const PATIENT_LOOKUP_SCOPE = ['patients', 'patients_to_ambulatories'];

function normalizeSearch(value: string): string {
  return value.normalize('NFD').replace(/[\u0300-\u036f]/gu, '').toLocaleLowerCase('it-IT').trim();
}

export function matchCommandCenterPatients(
  patients: readonly PatientLookupRow[], searchTokens: readonly string[], isPrivacyMode: boolean,
): CommandItem[] {
  if (searchTokens.length === 0) return [];
  const results: CommandItem[] = [];
  for (const patient of patients) {
    if (patient.isArchived || patient.deletedAt) continue;
    const fullName = patientDisplayName(patient);
    const haystack = normalizeSearch(`${fullName} ${patient.firstName} ${patient.lastName} ${patient.taxCode}`);
    if (!searchTokens.every(token => haystack.includes(token))) continue;
    results.push({
      id: `patient-${patient.id}`, label: fullName, icon: UserRound, href: `/patients/${patient.id}/modules`,
      hint: isPrivacyMode ? 'Scheda paziente' : (patient.taxCode || 'Scheda paziente'), patientId: patient.id, privateLabel: true,
    });
    if (results.length >= 6) break;
  }
  return results;
}

export function commandCenterStatusMessage(state: {
  loadPatients: boolean; loading: boolean; loaded: boolean; hasError: boolean; matchCount: number;
}): { role?: 'status' | 'alert'; text: string } | null {
  if (state.loadPatients) {
    if (state.hasError) return { role: 'alert', text: 'Elenco pazienti non disponibile.' };
    if (state.loading || !state.loaded) return { role: 'status', text: 'Ricerca in corso…' };
  }
  return state.matchCount === 0 ? { text: 'Nessun comando o paziente corrispondente.' } : null;
}

export function Kree8CommandCenter({
  mode,
  onClose,
  onOpenArea,
  onSearchRequest,
  onShowHelp,
  patientId,
}: {
  mode: CommandCenterMode;
  onClose: () => void;
  onOpenArea?: (area: AreaId) => void;
  onSearchRequest?: () => void;
  onShowHelp: () => void;
  patientId?: string;
}) {
  const { lombardy } = useTerritorialPacks();
  const { launch } = useSissHandoff({ patientId });
  const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode ?? false;
  const dialogRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const executedRef = useRef(false);
  const [query, setQuery] = useState('');
  const [activeCommandId, setActiveCommandId] = useState<string>();
  const router = useRouter();
  const select = (command?: CommandItem) => { setActiveCommandId(command?.id); if (command?.href) router.prefetch(command.href); };

  const normalized = normalizeSearch(query);
  const searchTokens = useMemo(() => normalized.split(/\s+/u).filter(Boolean), [normalized]);
  const loadPatients = mode === 'commands' && normalized.length >= 2;
  const patientsQuery = useLiveQueryState(async () => loadPatients ? db.listPatientLookup({ rejectAuthUnavailable: true }) : null, [loadPatients], null, PATIENT_LOOKUP_SCOPE);

  const commands = useMemo<CommandItem[]>(() => {
    const openArea = (area: AreaId) => {
      executedRef.current = true;
      onOpenArea?.(area);
      onClose();
    };
    const areaCommand = (id: string, label: string, hint: string, icon: typeof Search, area: AreaId): CommandItem =>
      onOpenArea
        ? { id, label, hint, icon, run: () => openArea(area) }
        : { id, label, hint, icon, href: `/?area=${area}` };

    const sectionItems: CommandItem[] = patientId
      ? [
        ...CHART_SECTIONS.filter(([hash]) => lombardy || hash !== 'siss').map(([hash, label, hint]) => ({
          id: `section-${hash}`,
          label: `Sezione: ${label}`,
          hint,
          icon: Layers,
          href: `/patients/${patientId}/modules#${hash}`,
        })),
        {
          id: 'patient-review',
          label: 'Revisione documenti',
          hint: 'Rivedi documenti e codifiche di questo paziente',
          icon: FileText,
          href: `/?area=revisione&paziente=${patientId}`,
        },
      ]
      : [];

    const base: CommandItem[] = [
      ...sectionItems,
      ...SISS_ACTION_LIST.filter(item => patientId && lombardy && item.inCommandPalette).map(item => ({
        id: `siss-${item.action}`, group: 'SISS · paziente aperto', label: item.shortLabel,
        hint: 'CF copiato all’apertura', icon: ExternalLink,
        run: () => {
          executedRef.current = true;
          void launch(item.action);
          onClose();
        },
      })),
      areaCommand('patients', 'Apri Pazienti', 'Elenco in carico e anteprima', Users, 'incarico'),
      areaCommand('agenda', 'Apri Oggi', 'Agenda, scaduti e ultime voci', CalendarClock, 'turno'),
      areaCommand('diary', 'Apri Diario', 'Voci cliniche recenti', FileText, 'diario'),
      { id: 'da-decidere', label: 'Apri Da decidere', hint: 'Coda visite e proposte in arrivo', icon: Inbox, href: '/da-decidere' },
      areaCommand('catalogs', 'Apri Repertori', 'Cataloghi farmaci e diagnosi', Database, 'repertori'),
      { id: 'analytics', label: 'Apri Analisi', hint: 'Indicatori e registro attività', icon: ChartNoAxesCombined, href: '/analytics' },
      { id: 'scales', label: 'Apri Scale cliniche', hint: 'Catalogo e somministrazione', icon: Scale, href: '/scales' },
      { id: 'settings', label: 'Apri Impostazioni', hint: 'Preferenze, sicurezza e archivio', icon: Settings, href: '/settings' },
      areaCommand('status', 'Stato operativo', 'Servizi e stato di MediFlow', Activity, 'governance'),
      onSearchRequest
        ? { id: 'search', label: 'Cerca paziente', hint: 'Cerca subito nell’elenco', icon: Search, run: () => { executedRef.current = true; onSearchRequest(); onClose(); } }
        : { id: 'search', label: 'Cerca paziente', hint: 'Vai alla ricerca nell’elenco', icon: Search, href: '/?area=incarico#ricerca-pazienti' },
      { id: 'new', label: 'Nuova scheda', hint: 'Inserisci un nuovo paziente', icon: Plus, href: '/patients/new' },
      { id: 'help', label: 'Aiuto tastiera', hint: 'Scorciatoie disponibili', icon: CircleHelp, run: onShowHelp },
    ];
    return base;
  }, [onClose, onOpenArea, onSearchRequest, onShowHelp, patientId, lombardy, launch]);

  const patientMatches = useMemo<CommandItem[]>(
    () => (loadPatients && !patientsQuery.error && patientsQuery.data ? matchCommandCenterPatients(patientsQuery.data, searchTokens, isPrivacyMode) : []),
    [isPrivacyMode, loadPatients, patientsQuery.data, patientsQuery.error, searchTokens],
  );

  const matches = useMemo(() => {
    const commandMatches = searchTokens.length === 0
      ? commands
      : commands.filter(command => {
        const text = normalizeSearch(`${command.group ?? ''} ${command.label} ${command.hint}`);
        return searchTokens.every(token => text.includes(token));
      });
    return [...commandMatches, ...patientMatches];
  }, [commands, patientMatches, searchTokens]);

  const activeCommand = matches.find(command => command.id === activeCommandId) ?? matches[0];
  const statusMessage = commandCenterStatusMessage({
    loadPatients, loading: patientsQuery.loading, loaded: patientsQuery.data !== null,
    hasError: Boolean(patientsQuery.error), matchCount: matches.length,
  });

  useLayoutEffect(() => {
    if (!mode) return;
    executedRef.current = false;
    const previouslyFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    setQuery('');
    setActiveCommandId(undefined);
    if (mode === 'commands') inputRef.current?.focus();
    else dialogRef.current?.querySelector<HTMLElement>(FOCUSABLE_SELECTOR)?.focus();
    return () => {
      if (!executedRef.current && previouslyFocused?.isConnected) previouslyFocused.focus();
    };
  }, [mode]);

  if (!mode) return null;

  const handleDialogKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === 'Escape') {
      event.preventDefault();
      onClose();
      return;
    }
    if (event.key !== 'Tab') return;
    const container = dialogRef.current;
    if (!container) return;
    const focusable = Array.from(container.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR));
    if (focusable.length === 0) return;
    const first = focusable[0];
    const last = focusable[focusable.length - 1];
    if (event.shiftKey && (document.activeElement === first || !container.contains(document.activeElement))) {
      event.preventDefault();
      last.focus();
    } else if (!event.shiftKey && (document.activeElement === last || !container.contains(document.activeElement))) {
      event.preventDefault();
      first.focus();
    }
  };

  const handleCommandKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    const index = activeCommand ? matches.indexOf(activeCommand) : -1;
    if (event.key === 'ArrowDown') {
      event.preventDefault();
      select(matches[Math.min(matches.length - 1, index + 1)]);
    } else if (event.key === 'ArrowUp') {
      event.preventDefault();
      select(matches[Math.max(0, index - 1)]);
    } else if (event.key === 'Home') {
      event.preventDefault();
      select(matches[0]);
    } else if (event.key === 'End') {
      event.preventDefault();
      select(matches.at(-1));
    } else if (event.key === 'Enter' && activeCommand) {
      event.preventDefault();
      const node = dialogRef.current?.querySelector<HTMLElement>(`#kree8-command-${CSS.escape(activeCommand.id)}`);
      if (node) node.click();
      else activeCommand.run?.();
    }
  };

  return (
    <div className={styles.backdrop} role="presentation" onMouseDown={(event) => event.target === event.currentTarget && onClose()}>
      <div
        ref={dialogRef}
        className={styles.dialog}
        role="dialog"
        aria-modal="true"
        aria-labelledby="kree8-command-title"
        onKeyDown={handleDialogKeyDown}
        data-testid="kree8-command-center"
      >
        <header className={styles.header}>
          <div>
            <p className={styles.caption}>{mode === 'commands' ? 'Navigazione rapida' : 'Tastiera'}</p>
            <h2 id="kree8-command-title" className={styles.title}>
              {mode === 'commands' ? 'Comandi MediFlow' : 'Aiuto e scorciatoie'}
            </h2>
          </div>
          <button type="button" className={styles.close} onClick={onClose} aria-label="Chiudi comandi" {...tooltipProps('Chiudi questa finestra', 'Esc')}>
            <X size={16} aria-hidden="true" />
          </button>
        </header>

        {mode === 'commands' ? (
          <>
            <label className={`mf-composite-field ${styles.searchField}`}>
              <Search size={15} aria-hidden="true" />
              <input
                ref={inputRef}
                role="combobox"
                aria-controls="kree8-command-list"
                aria-expanded={matches.length > 0}
                aria-activedescendant={activeCommand ? `kree8-command-${activeCommand.id}` : undefined}
                value={query}
                onChange={event => {
                  setQuery(event.target.value);
                  setActiveCommandId(undefined);
                }}
                onKeyDown={handleCommandKeyDown}
                placeholder="Cerca un comando, una sezione o un paziente…"
                aria-label="Cerca un comando"
              />
              <kbd>Esc</kbd>
            </label>
            <ul id="kree8-command-list" className={styles.commandList} role="listbox" aria-label="Comandi disponibili">
              {matches.map((command, index) => {
                const Icon = command.icon;
                const isSelected = command === activeCommand;
                const rowClass = isSelected ? styles.commandActive : styles.command;
                const content = (
                  <>
                    <Icon size={16} aria-hidden="true" />
                    <span>
                      <b>{command.privateLabel ? <PrivacyBlur>{command.label}</PrivacyBlur> : command.label}</b>
                      <small>{command.privateLabel ? <PrivacyBlur>{command.hint}</PrivacyBlur> : command.hint}</small>
                    </span>
                    {isSelected ? <CornerDownLeft size={14} aria-hidden="true" /> : null}
                  </>
                );
                return (
                  <li key={command.id} role="presentation">
                    {command.group && matches[index - 1]?.group !== command.group && <div className="type-meta px-3 py-2">{command.group}</div>}
                    {command.href ? (
                      <Link {...tooltipProps(command.hint, 'Invio')}
                        id={`kree8-command-${command.id}`}
                        href={command.href}
                        prefetch={false}
                        role="option"
                        aria-selected={isSelected}
                        className={rowClass}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => select(command)}
                        onClick={() => {
                          if (command.href?.includes('#') && command.href.split('#')[0] === window.location.pathname) {
                            executedRef.current = true;
                            onClose();
                          }
                        }}
                        onNavigate={() => {
                          executedRef.current = true;
                          if (command.patientId) beginPatientOpening(command.patientId);
                          onClose();
                        }}
                      >
                        {content}
                      </Link>
                    ) : (
                      <button {...tooltipProps(command.hint, 'Invio')}
                        type="button"
                        id={`kree8-command-${command.id}`}
                        role="option"
                        aria-selected={isSelected}
                        className={rowClass}
                        onMouseDown={(event) => event.preventDefault()}
                        onMouseEnter={() => select(command)}
                        onClick={command.run}
                      >
                        {content}
                      </button>
                    )}
                  </li>
                );
              })}
            </ul>
            {statusMessage ? <p className={styles.empty} role={statusMessage.role}>{statusMessage.text}</p> : null}
          </>
        ) : (
          <dl className={styles.shortcuts}>
            {SHORTCUTS.map(([keys, description]) => (
              <div key={keys}><dt><kbd>{keys}</kbd></dt><dd>{description}</dd></div>
            ))}
          </dl>
        )}
      </div>
    </div>
  );
}

export type { CommandCenterMode };
