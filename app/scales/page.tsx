'use client';

import { patientDisplayName } from '@/lib/patient-identity';
import { formatCountLabel } from '@/lib/format-count';
import { useEffect, useRef, useState } from 'react';
import {
    Activity,
    ArrowLeft,
    ArrowRight,
    Brain,
    ClipboardList,
    Ruler,
    Search,
    UserPlus,
    type LucideIcon,
} from 'lucide-react';
import { useRouter } from 'next/navigation';

import { Kree8WorkspaceShell } from '@/components/kree8/kree8-workspace-shell';
import { useLiveQueryState } from '@/lib/live-query';
import { readCockpitRows } from '@/components/kree8/cockpit-read-snapshot';
import { subscribeClientAccountAuthority } from '@/lib/security/client-auth-api';
import { readWorkspacePatientDirectory } from '@/lib/workspace-patient-directory';
import { SCALES } from '@/lib/scale-definitions';
import { scaleDisplayTitle } from '@/lib/scale-history';
import surface from '@/components/record-surface.module.css';
import styles from './scales.module.css';
import scaleStyles from '@/components/scales/scale-workspace.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacy } from '@/components/privacy-provider';

type ScaleCatalogItem = {
    id: string;
    category: string;
    icon: LucideIcon;
};

const SCALE_CATALOG: ScaleCatalogItem[] = [
    { id: 'mmse', category: 'Cognitivo e umore', icon: Brain },
    { id: 'gds', category: 'Cognitivo e umore', icon: Activity },
    { id: 'tinetti-poma28-v1', category: 'Autonomia e mobilità', icon: Ruler },
    { id: 'adl', category: 'Autonomia e mobilità', icon: ClipboardList },
    { id: 'iadl', category: 'Autonomia e mobilità', icon: ClipboardList },
].filter((item) => Boolean(SCALES[item.id]));

const SCALE_NAV_BASE = [{ href: '#catalogo', label: 'Catalogo' }];
const GROUPED_SCALE_CATALOG = Array.from(
    SCALE_CATALOG.reduce((groups, item) => {
        const current = groups.get(item.category) ?? [];
        current.push(item);
        groups.set(item.category, current);
        return groups;
    }, new Map<string, ScaleCatalogItem[]>()).entries()
);

export default function ScalesLibraryPage() {
    const router = useRouter();
    const { isPrivacyMode } = usePrivacy();
    const [selectedScale, setSelectedScale] = useState<string | null>(null);
    const [searchTerm, setSearchTerm] = useState('');
    const catalogSectionRef = useRef<HTMLElement | null>(null);
    const patientSectionRef = useRef<HTMLElement | null>(null);
    const patientSearchRef = useRef<HTMLInputElement | null>(null);

    const normalizedSearchTerm = searchTerm.trim().toLowerCase();
    const selectedScaleDefinition = selectedScale ? SCALES[selectedScale] : null;
    const navItems = selectedScaleDefinition
        ? [...SCALE_NAV_BASE, { href: '#paziente', label: 'Paziente' }]
        : SCALE_NAV_BASE;

    const snapshotVisibility = useRef({ valid: true });
    const [, invalidateSnapshot] = useState(0);
    useEffect(() => {
        snapshotVisibility.current = { valid: true };
        const hide = () => { snapshotVisibility.current.valid = false; invalidateSnapshot(value => value + 1); };
        const show = () => { if (!snapshotVisibility.current.valid) snapshotVisibility.current = { valid: true }; };
        window.addEventListener('pagehide', hide);
        window.addEventListener('pageshow', show);
        return () => {
            snapshotVisibility.current.valid = false;
            window.removeEventListener('pagehide', hide);
            window.removeEventListener('pageshow', show);
        };
    }, []);
    const patientRead = useLiveQueryState(async () => ({
        key: selectedScale,
        snapshot: await readCockpitRows(({ signal }) => selectedScaleDefinition ? readWorkspacePatientDirectory(signal) : Promise.resolve([]), snapshotVisibility.current),
    }), [selectedScale], undefined, ['patients', 'patients_to_ambulatories']);
    const { refresh } = patientRead;
    useEffect(() => subscribeClientAccountAuthority(() => {
        invalidateSnapshot(value => value + 1);
        refresh();
    }), [refresh]);
    const currentRead = patientRead.data?.key === selectedScale && patientRead.data.snapshot.isCurrent() ? patientRead.data.snapshot : undefined;
    const readFailed = !patientRead.loading && Boolean(patientRead.error || !currentRead);
    const patients = !patientRead.loading && !readFailed ? currentRead?.rows
        .filter(patient => !normalizedSearchTerm || `${patient.firstName} ${patient.lastName} ${patient.taxCode}`.toLowerCase().includes(normalizedSearchTerm))
        .slice(0, 8) : undefined;

    useEffect(() => {
        if (!selectedScaleDefinition) return;
        window.requestAnimationFrame(() => {
            patientSectionRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
            if (window.matchMedia('(pointer: fine)').matches) {
                patientSearchRef.current?.focus({ preventScroll: true });
            }
        });
    }, [selectedScaleDefinition]);

    const handleScaleChoice = (scaleId: string) => {
        setSelectedScale(scaleId);
    };

    const handleClearScale = () => {
        const chosenButton = catalogSectionRef.current?.querySelector<HTMLButtonElement>('button[aria-pressed="true"]');
        setSelectedScale(null);
        setSearchTerm('');
        window.requestAnimationFrame(() => {
            catalogSectionRef.current?.scrollIntoView({ behavior: window.matchMedia('(prefers-reduced-motion: reduce)').matches ? 'instant' : 'smooth', block: 'start' });
            chosenButton?.focus({ preventScroll: true });
        });
    };

    const handleSelectPatient = (patientId: string) => {
        if (!selectedScaleDefinition || patientRead.loading || readFailed || !currentRead?.isCurrent() || !patients?.some(patient => patient.id === patientId)) return;
        router.push(`/patients/${patientId}/scales/${selectedScaleDefinition.id}`);
    };

    return (
        <Kree8WorkspaceShell
            variant="overview"
            title="Scale cliniche"
            navItems={navItems}
        >
            <section id="catalogo" ref={catalogSectionRef} className={`${surface.tray} ${styles.catalogSection}`} data-record-tray="catalogo">
                <h2 className={surface.zoneTitle}>Scegli una scala</h2>
                {GROUPED_SCALE_CATALOG.map(([category, items]) => {
                    const CategoryIcon = category === 'Cognitivo e umore' ? Brain : Activity;
                    return <section key={category} className={surface.island}>
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon} aria-hidden="true"><CategoryIcon size={16} /></span>
                            <h3>{category} <span>{formatCountLabel(items.length, 'scala', 'scale')}</span></h3>
                        </div>
                        <div className={scaleStyles.catalog}>
                            {items.map((item) => {
                                const scale = SCALES[item.id];
                                const Icon = item.icon;
                                const isSelected = selectedScale === item.id;

                                return (
                                    <button {...tooltipProps('Sceglie questa scala, poi indichi il paziente')}
                                        key={item.id}
                                        type="button"
                                        onClick={() => handleScaleChoice(item.id)}
                                        aria-pressed={isSelected}
                                        className={`${scaleStyles.catalogLink} ${styles.instrumentRow}`}
                                    >
                                        <span className={surface.islandIcon} aria-hidden="true"><Icon size={16} /></span>
                                        <span>
                                            <strong className={scaleStyles.catalogTitle}>{scaleDisplayTitle(scale)}</strong>
                                            <span className={scaleStyles.catalogDescription}>{scale.description}</span>
                                        </span>
                                        <ArrowRight size={18} aria-hidden="true" />
                                    </button>
                                );
                            })}
                        </div>
                        </section>;
                    })}
            </section>

            {selectedScaleDefinition && (
                <section id="paziente" ref={patientSectionRef} className={`${surface.tray} ${styles.patientSection}`} data-record-tray="paziente">
                    <div className={surface.island}>
                        <div className={surface.islandHeader}>
                            <span className={surface.islandIcon} aria-hidden="true"><Search size={16} /></span>
                            <h2>Scegli il paziente</h2>
                            <button {...tooltipProps('Torna all’elenco delle scale')} type="button" onClick={handleClearScale} className={`${surface.islandAction} ${styles.changeScale}`}>
                                <ArrowLeft size={16} aria-hidden="true" />
                                Cambia scala
                            </button>
                        </div>
                        <p className={surface.pageMeta}>{scaleDisplayTitle(selectedScaleDefinition)}</p>

                        <div className={styles.patientSearch}>
                            <Search aria-hidden="true" style={{ color: 'var(--lume-ink-muted)' }} />
                            <input
                                ref={patientSearchRef}
                                value={searchTerm}
                                onChange={(event) => setSearchTerm(event.target.value)}
                                aria-label="Cerca paziente per nome o codice fiscale"
                                placeholder="Cerca per nome o codice fiscale"
                                className={surface.field}
                            />
                        </div>

                        <div className={scaleStyles.catalog} aria-busy={patientRead.loading}>
                            {patientRead.loading && <p role="status">Lettura delle schede in corso…</p>}
                            {readFailed && <div><p role="alert">Impossibile leggere le schede. Riprova.</p>
                                <button {...tooltipProps('Rilegge l’elenco delle schede')} type="button" onClick={refresh} className={scaleStyles.control}>Riprova</button></div>}
                            {patients?.map((patient) => (
                                <button {...tooltipProps('Avvia la scala scelta per questa scheda')}
                                    key={patient.id}
                                    type="button"
                                    onClick={() => handleSelectPatient(patient.id)}
                                    aria-label={isPrivacyMode ? undefined : `Avvia ${scaleDisplayTitle(selectedScaleDefinition)} per ${patientDisplayName(patient)}`}
                                    className={scaleStyles.catalogLink}
                                >
                                    <PrivacyBlur className="min-w-0">
                                        <strong className={styles.patientName} style={{ color: 'var(--lume-ink)' }}>{patientDisplayName(patient)}</strong>
                                        <span className={`lume-code ${styles.patientIdentity}`} style={{ color: 'var(--lume-ink-muted)' }}>{patient.taxCode}</span>
                                    </PrivacyBlur>
                                    <span className="inline-flex shrink-0 items-center gap-2 text-xs font-semibold" style={{ color: 'var(--lume-ink-muted)' }}>
                                        Avvia
                                        <ArrowRight className="h-4 w-4" />
                                    </span>
                                </button>
                            ))}

                            {patients?.length === 0 && (
                                <div className="text-sm" role="status" style={{ color: 'var(--lume-ink-muted)' }}>
                                    Nessuna scheda corrisponde alla ricerca.
                                </div>
                            )}

                            {patients && patients.length >= 8 && (
                                <div className="text-sm" style={{ color: 'var(--lume-ink-muted)' }}>
                                    Affina la ricerca per vedere altre schede.
                                </div>
                            )}
                        </div>

                        <div className="flex justify-end border-t pt-5" style={{ borderColor: 'color-mix(in srgb, var(--lume-ink) 10%, transparent)' }}>
                            <button {...tooltipProps('Apre una nuova scheda paziente')}
                                type="button"
                                onClick={() => router.push('/patients/new')}
                                className={scaleStyles.control}
                            >
                                <UserPlus className="h-4 w-4" />
                                Crea nuova scheda
                            </button>
                        </div>
                    </div>
                </section>
            )}
        </Kree8WorkspaceShell>
    );
}
