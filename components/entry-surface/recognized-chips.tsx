'use client';

import { useRef, useState, type KeyboardEvent } from 'react';
import type { SurfaceChip } from '@/lib/entry-surface/draft-items';
import styles from './entry-surface.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

const VISIBLE = 4;

export function RecognizedChips({ chips, status, onActivate, onDismiss }: {
    chips: SurfaceChip[];
    status: 'idle' | 'loading' | 'ready' | 'error';
    onActivate: (chip: SurfaceChip) => void;
    onDismiss: (chip: SurfaceChip) => void;
}) {
    const [expanded, setExpanded] = useState(false);
    const [focusIndex, setFocusIndex] = useState(0);
    const list = useRef<HTMLUListElement>(null);
    const shown = expanded ? chips : chips.slice(0, VISIBLE);
    const current = Math.min(focusIndex, Math.max(0, shown.length - 1));
    const focusChip = (index: number) => {
        const next = (index + shown.length) % shown.length;
        setFocusIndex(next);
        list.current?.querySelectorAll<HTMLButtonElement>('[data-chip-main]')[next]?.focus();
    };
    const onKeyDown = (event: KeyboardEvent<HTMLButtonElement>, index: number, chip: SurfaceChip) => {
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') { event.preventDefault(); focusChip(index + 1); }
        else if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') { event.preventDefault(); focusChip(index - 1); }
        else if ((event.key === 'Delete' || event.key === 'Backspace') && chip.state !== 'accepted') {
            event.preventDefault();
            onDismiss(chip);
            requestAnimationFrame(() => focusChip(index));
        }
    };
    return <section className={styles.chipsBlock} aria-labelledby="riconosciuti-titolo">
        <h3 id="riconosciuti-titolo" className={styles.sub}>Riconosciuti nel testo</h3>
        {status === 'error' ? <p className={styles.hint} role="status">Cataloghi locali non disponibili: usa Aggiungi.</p>
            : status !== 'ready' ? <p className={styles.hint} role="status">Lettura dei cataloghi locali…</p>
                : chips.length === 0 ? <p className={styles.hint}>Nessun termine dei cataloghi locali nel testo.</p>
                    : <ul ref={list} className={styles.chips} aria-labelledby="riconosciuti-titolo">
                        {shown.map((chip, index) => <li key={chip.key} className={styles.chip} data-state={chip.state} data-testid="entry-chip">
                            <button type="button" data-chip-main className={styles.chipMain} tabIndex={index === current ? 0 : -1}
                                aria-label={chip.accessibleName} aria-disabled={chip.action === 'none' ? true : undefined}
                                onFocus={() => setFocusIndex(index)}
                                onKeyDown={event => onKeyDown(event, index, chip)}
                                onClick={() => { if (chip.action !== 'none') onActivate(chip); }}>
                                <span className={styles.dot} aria-hidden="true" />
                                <b>{chip.label}</b>
                                {chip.code ? <span className="lume-code">{chip.code}</span> : null}
                                <span>{chip.note}</span>
                            </button>
                            {chip.state !== 'accepted' && chip.state !== 'present' ? <button {...tooltipProps('Scarta questa proposta riconosciuta')} type="button" className={styles.chipDismiss} tabIndex={-1}
                                aria-label={`Scarta la proposta ${chip.label}`} onClick={() => onDismiss(chip)}>×</button> : null}
                        </li>)}
                        {chips.length > VISIBLE ? <li className={styles.more}>
                            <button {...tooltipProps('Mostra o riduce l’elenco delle proposte riconosciute')} type="button" className="mf-button-text" aria-expanded={expanded} onClick={() => setExpanded(value => !value)}>
                                {expanded ? 'Mostra meno' : `altri ${chips.length - VISIBLE}`}
                            </button>
                        </li> : null}
                    </ul>}
    </section>;
}
