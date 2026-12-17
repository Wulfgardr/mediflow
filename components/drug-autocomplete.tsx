'use client';

import { autocompleteKeyboard } from './autocomplete-keyboard';
import { useState, useRef, useEffect, useId } from 'react';
import type { AifaDrug } from '@/lib/db';
import {
    commitDrugAutocompleteQueryChange,
    createDrugAutocompleteSearch,
    isAicCodeSystem,
    type DrugAutocompleteCatalogState,
} from '@/lib/drug-autocomplete-search';
import { Search, X, Pill, Database, Activity } from 'lucide-react';
import Link from 'next/link';
import styles from './drug-autocomplete.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

interface DrugAutocompleteProps {
    /** Con un catalogo non AIFA il codice non è un AIC: `aic` arriva vuoto e il codice resta nel catalogo. */
    onSelect: (drug: AifaDrug) => void;
    id?: string;
    placeholder?: string;
    autoFocus?: boolean;
    defaultValue?: string;
    onInvalidate?: () => void;
    invalid?: boolean;
    describedBy?: string;
}

const drugInputClassName = `mf-input mf-search-input h-11 text-sm ${styles.input}`;
const drugPopoverClassName = 'absolute z-[100] mt-2 max-h-80 w-full overflow-y-auto rounded-[var(--lume-radius-control)] border border-[color:color-mix(in_srgb,var(--lume-ink)_14%,transparent)] bg-[color:var(--lume-surface-field)] p-2 shadow-[0_2px_8px_color-mix(in_srgb,var(--lume-ink)_10%,transparent)]';
const drugRowClassName = 'w-full rounded-[calc(var(--lume-radius-control)_-_4px)] px-3 py-3 text-left transition-[background-color] duration-[var(--lume-dur-riga)] hover:bg-[color:var(--lume-surface-focal)] focus:bg-[color:var(--lume-surface-focal)] focus:outline-none';

export default function DrugAutocomplete({ onSelect, id, placeholder = "Cerca per nome o principio attivo...", autoFocus = false, defaultValue = "", onInvalidate, invalid = false, describedBy }: DrugAutocompleteProps) {
    const [query, setQuery] = useState(defaultValue);
    const [results, setResults] = useState<AifaDrug[]>([]);
    const [isOpen, setIsOpen] = useState(false);
    const [isLoading, setIsLoading] = useState(false);
    const [catalogState, setCatalogState] = useState<DrugAutocompleteCatalogState>('ready');
    const [codeSystem, setCodeSystem] = useState<string | undefined>(undefined);
    const [searchFailed, setSearchFailed] = useState(false);
    /* WUL-UIUX (Fase 5): pattern combobox ARIA + navigazione da tastiera. */
    const [activeIndex, setActiveIndex] = useState(-1);
    const listboxId = useId();
    const optionId = (index: number) => `${listboxId}-opt-${index}`;
    const wrapperRef = useRef<HTMLDivElement>(null);
    const [drugSearch] = useState(() => createDrugAutocompleteSearch()); // WUL-488
    /* WUL-UIUX: in modifica il campo parte con defaultValue (nome farmaco):
       non deve far partire una ricerca ne aprire il popover finche il medico non
       digita davvero. */
    const hasUserTyped = useRef(false);

    // Debounce search
    useEffect(() => {
        drugSearch.abort(); // WUL-488
        if (!hasUserTyped.current) return () => drugSearch.abort();
        const trimmed = query.trim();
        if (trimmed.split(/\s+/, 1)[0].length < 3) {
            setIsLoading(false);
            return;
        }
        const timer = setTimeout(async () => {
            if (!hasUserTyped.current) return;
            setIsLoading(true);
            try {
                const result = await drugSearch.run(trimmed);
                if (result === null) return;
                setResults(result.items);
                setCatalogState(result.catalogState);
                setCodeSystem(result.codeSystem);
                setSearchFailed(false);
            } catch (error) {
                console.error("Drug search error", error);
                setCatalogState('ready');
                setSearchFailed(true);
                setResults([]);
            }
            setActiveIndex(-1);
            setIsOpen(true);
            setIsLoading(false);
        }, 65);

        return () => {
            clearTimeout(timer);
            drugSearch.abort();
        };
    }, [drugSearch, query]);

    // Handle outside click
    useEffect(() => {
        function handleClickOutside(event: MouseEvent) {
            if (wrapperRef.current && !wrapperRef.current.contains(event.target as Node)) {
                hasUserTyped.current = false;
                drugSearch.abort();
                setIsLoading(false);
                setIsOpen(false);
            }
        }
        document.addEventListener("mousedown", handleClickOutside);
        return () => document.removeEventListener("mousedown", handleClickOutside);
    }, [drugSearch]);

    const handleSelect = (drug: AifaDrug) => {
        hasUserTyped.current = false;
        commitDrugAutocompleteQueryChange(drugSearch, setQuery, drug.name, () => setIsLoading(false)); // WUL-488
        setIsOpen(false);
        setResults([]);
        setActiveIndex(-1);
        onSelect(isAicCodeSystem(codeSystem) ? drug : { ...drug, aic: '' });
    };

    const handleKeyDown = autocompleteKeyboard(results, isOpen, activeIndex, setIsOpen, setActiveIndex, handleSelect, () => {
        hasUserTyped.current = false; drugSearch.abort();
        setIsLoading(false);
    });

    return (
        // WUL-229: drug autocomplete now uses mf-input + mf-popover (vitreous tier)
        <div ref={wrapperRef} className="relative w-full">
            <div className="relative">
                <Search className="absolute left-3 top-1/2 -translate-y-1/2 w-4 h-4" style={{ color: 'var(--lume-ink-muted)' }} />
                <input
                    id={id}
                    type="text"
                    role="combobox"
                    aria-expanded={isOpen}
                    aria-controls={listboxId}
                    aria-autocomplete="list"
                    aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
                    aria-invalid={invalid || undefined}
                    aria-describedby={describedBy}
                    value={query}
                    onChange={(e) => {
                        hasUserTyped.current = true;
                        setResults([]); setIsOpen(false); setActiveIndex(-1);
                        commitDrugAutocompleteQueryChange(drugSearch, setQuery, e.target.value); // WUL-488
                        onInvalidate?.();
                    }}
                    onKeyDown={handleKeyDown}
                    placeholder={placeholder}
                    autoFocus={autoFocus}
                    className={drugInputClassName}
                />

                {isLoading && (
                    <div className="absolute right-3 top-1/2 -translate-y-1/2">
                        <div className="w-4 h-4 border-2 border-t-transparent rounded-full animate-spin" style={{ borderColor: 'var(--lume-ink)', borderTopColor: 'transparent' }}></div>
                    </div>
                )}

                {!isLoading && query && (
                    <button {...tooltipProps('Svuota la ricerca del farmaco')}
                        type="button"
                        onClick={() => { setResults([]); setActiveIndex(-1); setIsOpen(false); commitDrugAutocompleteQueryChange(drugSearch, setQuery, ''); onInvalidate?.(); }}
                        className="mf-button-icon absolute right-0 top-1/2 -translate-y-1/2"
                        style={{ color: 'var(--lume-ink-muted)' }}
                        aria-label="Cancella ricerca"
                    >
                        <X className="w-4 h-4" />
                    </button>
                )}
            </div>

            {isOpen && results.length > 0 && (
                <div className={drugPopoverClassName} role="listbox" id={listboxId} aria-label="Risultati catalogo farmaci">
                    <div role="presentation" className="mb-1 flex items-center justify-between gap-3 border-b border-[color:color-mix(in_srgb,var(--lume-ink)_10%,transparent)] px-2 pb-2 text-xs font-semibold uppercase tracking-[0.18em] text-[color:var(--lume-ink-muted)]">
                        <span>Risultati catalogo ({results.length})</span>
                        <span className="flex items-center gap-1">
                            <Database className="w-3 h-3" />
                            {catalogState === 'ready' && isAicCodeSystem(codeSystem) ? 'AIFA locale' : 'Catalogo locale'}
                        </span>
                    </div>

                    {results.map((drug, index) => (
                        <button
                            key={drug.aic}
                            type="button"
                            role="option"
                            id={optionId(index)}
                            aria-selected={index === activeIndex}
                            onClick={() => handleSelect(drug)}
                            onMouseEnter={() => setActiveIndex(index)}
                            className={`${drugRowClassName} ${index === activeIndex ? 'lume-focal bg-[color:var(--lume-surface-focal)] [--lume-focal-shadow-opacity:1]' : ''}`}
                            aria-label={`Seleziona ${drug.name}`}
                        >
                            <div className="flex justify-between items-start w-full">
                                <div className="flex-1 pr-2">
                                    <div className="text-sm font-semibold text-[color:var(--lume-ink)]">{drug.name}</div>
                                    {drug.packaging && (
                                        <div className="mt-0.5 text-xs font-medium text-[color:var(--lume-ink-muted)]">{drug.packaging}</div>
                                    )}
                                    <div className="mt-1 flex items-center gap-1 text-xs font-medium text-[color:var(--lume-ink-muted)]">
                                        <Activity className="w-3 h-3" />
                                        {drug.activePrinciple}
                                    </div>
                                    <div className="mt-1 truncate text-xs text-[color:var(--lume-ink-muted)]">
                                        {drug.company} {drug.class ? `• ${isAicCodeSystem(codeSystem) ? 'Fascia' : 'Classe'} ${drug.class}` : ''} {drug.atc ? `• ATC: ${drug.atc}` : ''}
                                    </div>
                                </div>
                                <div className="text-right shrink-0">
                                    <span className="apple-chip lume-registro text-xs">{isAicCodeSystem(codeSystem) ? 'AIC' : codeSystem} {drug.aic}</span>
                                    {drug.price !== undefined && drug.price > 0 && (
                                        <div className="mt-1 text-xs font-medium text-[color:var(--lume-ink-muted)]">€ {drug.price.toFixed(2)}</div>
                                    )}
                                </div>
                            </div>
                        </button>
                    ))}
                </div>
            )}

            {isOpen && query.length > 2 && results.length === 0 && !isLoading && (
                <div className={`${drugPopoverClassName} p-5 text-center`}>
                    <Pill className="mx-auto mb-2 h-7 w-7 text-[color:var(--lume-ink-muted)]" />
                    {catalogState === 'not-imported' ? (
                        <>
                            <p className="text-sm font-semibold text-[color:var(--lume-ink)]">Catalogo farmaci non importato.</p>
                            <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]">
                                Importa il catalogo AIFA o quello di un’altra agenzia in{' '}
                                <Link {...tooltipProps('Apre le impostazioni per importare il catalogo farmaci')} href="/settings/repertori" className="font-semibold text-[color:var(--lume-accent)] underline-offset-2 hover:underline">
                                    Impostazioni, Repertori
                                </Link>
                                , poi ripeti la ricerca.
                            </p>
                        </>
                    ) : searchFailed ? (
                        <>
                            <p className="text-sm font-semibold text-[color:var(--lume-ink)]">Catalogo farmaci non leggibile.</p>
                            <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]">Riprova oppure inserisci il farmaco manualmente.</p>
                        </>
                    ) : (
                        <>
                            <p className="text-sm font-semibold text-[color:var(--lume-ink)]">Nessun farmaco trovato nel catalogo locale.</p>
                            <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]">Prova nome commerciale, principio attivo o AIC, oppure usa “Farmaco manuale o galenico”.</p>
                        </>
                    )}
                </div>
            )}
        </div>
    );
}
