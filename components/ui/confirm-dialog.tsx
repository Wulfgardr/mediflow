'use client';

/* WUL-UIUX: dialogo di conferma accessibile e tematizzato, con campo
   motivazione opzionale (sostituisce prompt() per l'eliminazione clinica). Riusa
   useDialogA11y (Escape, focus trap, restore) e lo stile mf-modal. useConfirm()
   ritorna una Promise e richiede il provider tematizzato. */

import { createContext, useCallback, useContext, useId, useRef, useState, type ReactNode } from 'react';
import { AlertTriangle, X } from 'lucide-react';

import { useDialogA11y } from './use-dialog-a11y';

export interface ConfirmOptions {
    title: ReactNode;
    message?: ReactNode;
    confirmLabel?: string;
    cancelLabel?: string;
    tone?: 'danger' | 'default';
    requireReason?: boolean;
    reasonLabel?: string;
    reasonPlaceholder?: string;
}

export interface ConfirmResult {
    confirmed: boolean;
    reason?: string;
}

type ConfirmFn = (options: ConfirmOptions) => Promise<ConfirmResult>;

const ConfirmContext = createContext<ConfirmFn | null>(null);

export function ConfirmProvider({ children }: { children: ReactNode }) {
    const [options, setOptions] = useState<ConfirmOptions | null>(null);
    const [reason, setReason] = useState('');
    const resolverRef = useRef<((result: ConfirmResult) => void) | null>(null);
    const dialogRef = useRef<HTMLDivElement>(null);
    const cancelRef = useRef<HTMLButtonElement>(null);
    const reasonRef = useRef<HTMLTextAreaElement>(null);
    const titleId = useId();
    const messageId = useId();
    const reasonId = useId();

    const close = useCallback((result: ConfirmResult) => {
        resolverRef.current?.(result);
        resolverRef.current = null;
        setOptions(null);
        setReason('');
    }, []);

    useDialogA11y(options !== null, dialogRef, () => close({ confirmed: false }), options?.requireReason ? reasonRef : cancelRef);

    const confirm = useCallback<ConfirmFn>((opts) => {
        /* WUL-UIUX: se un dialogo e gia aperto, risolvi la Promise pendente
           come annullata prima di rimpiazzarla, altrimenti resterebbe irrisolta. */
        resolverRef.current?.({ confirmed: false });
        resolverRef.current = null;
        setOptions(opts);
        setReason('');
        return new Promise<ConfirmResult>((resolve) => {
            resolverRef.current = resolve;
        });
    }, []);

    const isDanger = options?.tone === 'danger';
    const reasonMissing = Boolean(options?.requireReason) && reason.trim().length === 0;

    return (
        <ConfirmContext.Provider value={confirm}>
            {children}
            {options ? (
                <div className="mf-modal-backdrop animate-in fade-in duration-[var(--lume-dur-riga)]">
                    <button
                        type="button"
                        aria-label="Chiudi sfondo"
                        className="absolute inset-0 cursor-default"
                        onClick={() => close({ confirmed: false })}
                    />
                    {/* Keep the entry animation, but apply viewport height changes immediately. */}
                    <div
                        ref={dialogRef}
                        role="dialog"
                        aria-modal="true"
                        aria-labelledby={titleId}
                        aria-describedby={options.message ? messageId : undefined}
                        tabIndex={-1}
                        className="mf-modal-shell lume-overlay-shadow relative w-full max-w-md max-h-[calc(100dvh-2.5rem)] overflow-y-auto transition-none animate-in fade-in zoom-in-95 duration-[var(--lume-dur-fuoco)]"
                    >
                        {/* WUL-678: danger retains its signal; ordinary confirmations have no decorative stripe. */}
                        {isDanger ? <div aria-hidden className="h-1.5 w-full" style={{ background: 'var(--lume-signal-critical)' }} /> : null}
                        <div className="p-6">
                            <div className="mb-4 flex items-start justify-between gap-4">
                                <div className="flex min-w-0 items-start gap-3">
                                    {isDanger ? (
                                        <span className="rounded-[var(--lume-radius-control)] p-3" style={{ background: 'color-mix(in srgb, var(--lume-signal-critical) 12%, transparent)', color: 'var(--lume-signal-critical)' }}>
                                            <AlertTriangle className="h-5 w-5" />
                                        </span>
                                    ) : null}
                                    <h3 id={titleId} className="type-threshold min-w-0 [overflow-wrap:anywhere] text-[color:var(--lume-ink)]">
                                        {options.title}
                                    </h3>
                                </div>
                                <button onClick={() => close({ confirmed: false })} className="mf-button-icon" aria-label="Chiudi">
                                    <X className="h-4 w-4" />
                                </button>
                            </div>

                            {options.message ? (
                                <p id={messageId} className="text-sm leading-6 text-[color:var(--lume-ink-muted)]">{options.message}</p>
                            ) : null}

                            {options.requireReason ? (
                                <div className="mt-4">
                                    <label htmlFor={reasonId} className="mf-field-label">
                                        {options.reasonLabel ?? 'Motivazione'} <span style={{ color: 'var(--lume-signal-critical)' }}>*</span>
                                    </label>
                                    <textarea
                                        id={reasonId}
                                        ref={reasonRef}
                                        aria-required
                                        value={reason}
                                        onChange={(event) => setReason(event.target.value)}
                                        rows={3}
                                        className="mf-input"
                                        placeholder={options.reasonPlaceholder}
                                    />
                                </div>
                            ) : null}

                            <div className="mt-6 flex flex-wrap justify-end gap-3 [&_button]:max-w-full [&_button]:whitespace-normal">
                                <button ref={cancelRef} type="button" onClick={() => close({ confirmed: false })} className={isDanger ? "mf-button-primary" : "mf-btn-secondary"}>
                                    {options.cancelLabel ?? 'Annulla'}
                                </button>
                                <button
                                    type="button"
                                    disabled={reasonMissing}
                                    onClick={() => close({ confirmed: true, reason: options.requireReason ? reason.trim() : undefined })}
                                    className={isDanger ? "mf-button-destructive px-5 py-2.5" : "ui-btn-primary px-5 py-2.5 disabled:opacity-50"}
                                >
                                    {options.confirmLabel ?? 'Conferma'}
                                </button>
                            </div>
                        </div>
                    </div>
                </div>
            ) : null}
        </ConfirmContext.Provider>
    );
}

export function useConfirm(): ConfirmFn {
    const context = useContext(ConfirmContext);
    if (context) return context;
    /* fail closed invece di degradare a una conferma nativa non tematizzata. */
    throw new Error('useConfirm deve essere usato dentro ConfirmProvider');
}
