'use client';

import { z } from 'zod';
import { autocompleteKeyboard } from './autocomplete-keyboard';
import { useEffect, useId, useRef, useState } from 'react';
import { Search, X } from 'lucide-react';
import { subscribeDbChange, useLiveQuery } from '@/lib/live-query';
import { tooltipProps } from '@/lib/ui/tooltip';

type ExemptionOption = {
    code: string;
    description: string;
    type?: string | null;
};

const exemptionItemsSchema = z.array(z.object({ code: z.string(), description: z.string().min(1) }));
const exemptionDescriptionCache = new Map<string, string>();
let exemptionCacheSubscribed = false;

export async function readExemptionDescriptions(codes: readonly string[]): Promise<Map<string, string>> {
    if (!exemptionCacheSubscribed) {
        exemptionCacheSubscribed = true;
        subscribeDbChange(() => exemptionDescriptionCache.clear(), ['exemptions']);
    }
    const wanted = [...new Set(codes.map(code => code.trim().toUpperCase()).filter(Boolean))];
    const missing = wanted.filter(code => !exemptionDescriptionCache.has(code));
    const response = missing.length ? await fetch(`/api/exemptions?codes=${encodeURIComponent(missing.join(','))}`, { cache: 'no-store' }).catch(() => null) : null;
    const parsed = exemptionItemsSchema.safeParse(response?.ok ? await response.json().catch(() => null) : null);
    for (const item of parsed.success ? parsed.data : []) exemptionDescriptionCache.set(item.code.trim().toUpperCase(), item.description);
    return new Map(wanted.map(code => [code, exemptionDescriptionCache.get(code) ?? '']));
}

interface ExemptionSelectorProps {
    value: string[];
    onChange: (codes: string[]) => void;
}

export default function ExemptionSelector({ value, onChange }: ExemptionSelectorProps) {
    const pending = useRef<AbortController | null>(null);
    const rootRef = useRef<HTMLDivElement>(null);

    const [query, setQuery] = useState('');
    const [results, setResults] = useState<ExemptionOption[]>([]);
    const [isLoading, setIsLoading] = useState(false);
    const [isOpen, setIsOpen] = useState(false);
    const [activeIndex, setActiveIndex] = useState(-1);
    const listboxId = useId();
    const optionId = (index: number) => `${listboxId}-opt-${index}`;
    const catalogCount = useLiveQuery(async () => {
        const response = await fetch('/api/exemptions?count=1');
        if (!response.ok) return null;
        const payload = await response.json();
        return Number(payload.count || 0);
    }, [], null, ['exemptions']);
    const codesKey = value.join(',');
    const descriptions = useLiveQuery(() => readExemptionDescriptions(value), [codesKey], undefined, ['exemptions']);

    useEffect(() => {
        const onClickOutside = (event: MouseEvent) => {
            if (!rootRef.current) return;
            if (event.target instanceof Node && rootRef.current.contains(event.target)) return;
            pending.current?.abort();
            setIsLoading(false);
            setIsOpen(false);
        };

        window.addEventListener('mousedown', onClickOutside);
        return () => window.removeEventListener('mousedown', onClickOutside);
    }, []);

    useEffect(() => {
        const trimmed = query.trim();
        setIsOpen(false); setResults([]); setActiveIndex(-1);
        if (trimmed.length < 2) {
            setIsLoading(false);
            return;
        }

        const controller = new AbortController();
        pending.current = controller;
        const timeout = window.setTimeout(async () => {
            if (controller.signal.aborted) return;
            setIsLoading(true);
            try {
                const response = await fetch(`/api/exemptions?q=${encodeURIComponent(trimmed)}`, { signal: controller.signal });
                if (!response.ok) return;
                const items: ExemptionOption[] = await response.json();
                controller.signal.throwIfAborted();
                setResults(items);
                setActiveIndex(-1);
                setIsOpen(true);
            } catch (error) {
                if ((error as Error).name !== 'AbortError') {
                    console.error('Failed to search exemptions', error);
                }
            } finally {
                if (!controller.signal.aborted) setIsLoading(false);
            }
        }, 65);

        return () => {
            controller.abort();
            window.clearTimeout(timeout);
        };
    }, [query]);

    const addCode = (code: string) => {
        if (!code || value.includes(code)) return;
        onChange([...value, code]);
        setQuery('');
        setResults([]);
        setIsOpen(false);
        setActiveIndex(-1);
    };

    const removeCode = (code: string) => {
        onChange(value.filter((item) => item !== code));
    };

    const handleKeyDown = autocompleteKeyboard(results, isOpen, activeIndex, setIsOpen, setActiveIndex,
        item => addCode(item.code), () => { pending.current?.abort(); setIsLoading(false); });

    return (
        <div ref={rootRef} className="space-y-3">
            <div className="relative">
                <Search className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[color:var(--lume-ink-muted)]" />
                <input
                    type="text"
                    role="combobox"
                    aria-label="Cerca codice o descrizione esenzione"
                    aria-expanded={isOpen && results.length > 0}
                    aria-controls={listboxId}
                    aria-autocomplete="list"
                    aria-activedescendant={activeIndex >= 0 ? optionId(activeIndex) : undefined}
                    value={query}
                    onChange={(event) => setQuery(event.target.value)}
                    onKeyDown={handleKeyDown}
                    onFocus={() => setIsOpen(results.length > 0)}
                    placeholder="Cerca codice o descrizione esenzione (min 2 caratteri)"
                    className="mf-input"
                    /* WUL-UIUX: .mf-input ha padding shorthand unlayered che
                       batte la utility pl-*, quindi forziamo lo spazio per l'icona qui. */
                    style={{ paddingLeft: '2.5rem' }}
                />

                {isOpen && (
                    <div
                        className="absolute z-30 mt-2 max-h-72 w-full overflow-auto rounded-[var(--lume-radius-control)] border border-[color:color-mix(in_srgb,var(--lume-ink)_14%,transparent)] bg-[color:var(--lume-surface-field)] p-1 shadow-[0_2px_8px_color-mix(in_srgb,var(--lume-ink)_10%,transparent)]"
                        role="listbox"
                        id={listboxId}
                        aria-label="Risultati catalogo esenzioni"
                    >
                        {isLoading ? (
                            <p className="px-3 py-2 text-xs text-[color:var(--lume-ink-muted)]">Ricerca in corso...</p>
                        ) : catalogCount === 0 ? (
                            <div className="space-y-1 px-3 py-2 text-xs text-[color:var(--lume-signal-warning)] dark:text-[color:rgb(230,180,120)]">
                                <p>Catalogo esenzioni vuoto.</p>
                                <a {...tooltipProps('Apre le impostazioni per importare il catalogo esenzioni')} href="/settings" className="underline text-[color:var(--lume-accent)]">
                                    Vai in Impostazioni e importa i file esenzioni.
                                </a>
                            </div>
                        ) : results.length === 0 ? (
                            <p className="px-3 py-2 text-xs text-[color:var(--lume-ink-muted)]">Nessun codice trovato.</p>
                        ) : (
                            <div className="space-y-0.5">
                                {results.map((result, index) => {
                                    const selected = value.includes(result.code);
                                    return (
                                        <button
                                            key={result.code}
                                            type="button"
                                            role="option"
                                            id={optionId(index)}
                                            aria-selected={index === activeIndex}
                                            onClick={() => addCode(result.code)}
                                            onMouseEnter={() => setActiveIndex(index)}
                                            disabled={selected}
                                            className={`w-full rounded-[var(--lume-radius-control)] px-3 py-2 text-left transition-[background-color] duration-[var(--lume-dur-riga)] ${selected
                                                ? 'bg-[color:var(--lume-surface-focal)] opacity-60'
                                                : `hover:bg-[color:var(--lume-surface-focal)] ${index === activeIndex ? 'lume-focal bg-[color:var(--lume-surface-focal)] [--lume-focal-shadow-opacity:1]' : ''}`
                                                }`}
                                        >
                                            <div className="flex items-center justify-between gap-3">
                                                <p className="lume-registro text-xs font-semibold text-[color:var(--lume-ink)]">{result.code}</p>
                                                {result.type && (
                                                    <span className="rounded-full bg-black/5 px-2 py-0.5 text-xs text-[color:var(--lume-ink-muted)] dark:bg-white/10">
                                                        {result.type}
                                                    </span>
                                                )}
                                            </div>
                                            <p className="mt-1 text-xs text-[color:var(--lume-ink-muted)]">{result.description}</p>
                                        </button>
                                    );
                                })}
                            </div>
                        )}
                    </div>
                )}
            </div>

            {value.length > 0 ? (
                <div className="flex flex-wrap gap-2">
                    {value.map((code) => {
                        return (
                            <span
                                key={code}
                                className="inline-flex items-center gap-2 rounded-full border border-[color:color-mix(in_srgb,var(--lume-accent)_18%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-accent)_8%,var(--lume-surface-field))] py-1 pl-2.5 pr-2 text-xs text-[color:var(--lume-accent)]"
                            >
                                <span className="lume-registro font-semibold">{code}</span>
                                <span className="max-w-[340px] truncate">{descriptions?.get(code.trim().toUpperCase()) || 'Descrizione non caricata'}</span>
                                <button {...tooltipProps('Toglie questa esenzione dalla scheda')}
                                    type="button"
                                    onClick={() => removeCode(code)}
                                    className="text-[color:var(--lume-ink-muted)] transition-colors hover:text-[color:var(--lume-signal-critical)]"
                                    aria-label={`Rimuovi ${code}`}
                                >
                                    <X className="h-3.5 w-3.5" />
                                </button>
                            </span>
                        );
                    })}
                </div>
            ) : (
                <p className="text-xs text-[color:var(--lume-ink-muted)]">
                    {catalogCount === 0 ? 'Catalogo non ancora caricato: importa i file esenzioni nelle impostazioni.' : 'Nessuna esenzione associata.'}
                </p>
            )}
        </div>
    );
}
