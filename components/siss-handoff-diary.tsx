'use client';

import { SISS_ACTION_LIST, getSissActionDescriptor } from '@/lib/siss-catalog';
import { type FormEvent, useEffect, useId, useMemo, useRef, useState } from 'react';
import { CheckCircle2, LoaderCircle, MoreHorizontal, Plus } from 'lucide-react';
import { db, captureSissHandoffWritePrecondition, resolveSissHandoffDraftPrecondition, type SissHandoffWritePrecondition, type SissHandoffEvent, type SissHandoffOutcome } from '@/lib/db';
import { useLiveQueryState } from '@/lib/live-query';
import { writeFailureMessage } from '@/lib/write-failure-message';
import { ViewState } from '@/components/ui/view-state';
import { Button } from '@/components/ui/button';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { Disclosure } from '@/components/disclosure';
import PrivacyBlur from '@/components/privacy-blur';
import { formatCountLabel } from '@/lib/format-count';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import styles from './clinical-register.module.css';
import local from './siss-workspace.module.css';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { tooltipProps } from '@/lib/ui/tooltip';

type Props = {
    patientId: string;
    embedded?: boolean;
};

type FormState = {
    action: string;
    moduleLabel: string;
    reason: string;
    outcome: SissHandoffOutcome;
    nextAction: string;
    notes: string;
};

const MODULE_OPTIONS = SISS_ACTION_LIST;

const OUTCOME_OPTIONS: Array<{ value: SissHandoffOutcome; label: string }> = [
    { value: 'started', label: 'Avviato' },
    { value: 'completed', label: 'Completato' },
    { value: 'blocked', label: 'Bloccato' },
    { value: 'cancelled', label: 'Annullato' },
];

const PENDING_SHOWN = 3;

function emptyForm(): FormState {
    return {
        action: 'prescription.create',
        moduleLabel: getSissActionDescriptor('prescription.create').label,
        reason: '',
        outcome: 'completed',
        nextAction: '',
        notes: '',
    };
}

function optionalValue(value: string): string | undefined {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function formatDate(value: Date | string | undefined): string {
    if (!value) return 'Non indicato';
    const date = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(date.getTime())) return String(value);
    return new Intl.DateTimeFormat('it-IT', {
        day: '2-digit',
        month: '2-digit',
        hour: '2-digit',
        minute: '2-digit',
    }).format(date);
}

function outcomeLabel(value: SissHandoffOutcome): string {
    return OUTCOME_OPTIONS.find((item) => item.value === value)?.label ?? value;
}

export default function SissHandoffDiary({ patientId, embedded = false }: Props) {
    const confirm = useConfirm();
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [form, setForm] = useState<FormState>(() => emptyForm());

    const { data: handoffs, error: handoffsError, refresh: refreshHandoffs } = useLiveQueryState(
        async () => {
            const items = await db.sissHandoffs.query({ patientId })
                .filter((item: SissHandoffEvent) => item.patientId === patientId)
                .toArray();
            return items.sort((left, right) => new Date(right.startedAt).getTime() - new Date(left.startedAt).getTime());
        },
        [patientId],
        undefined,
        ['siss_handoff_events'],
    );

    const formId = useId();
    const createRef = useRef<HTMLButtonElement>(null);
    const formRef = useRef<HTMLFormElement>(null);
    useRuntimeTwinPendingForm(isFormOpen);
    useEffect(() => { if (isFormOpen) formRef.current?.querySelector<HTMLSelectElement>('select')?.focus(); }, [isFormOpen]);

    // WUL-800: più passaggi aperti per lo stesso paziente sono ammessi. Ogni apertura del portale ne crea
    // uno: si mostrano i più recenti e si dice quanti altri restano aperti, senza nasconderli.
    const pendingHandoffs = useMemo(
        () => (handoffs ?? []).filter((item) => item.outcome === 'started'),
        [handoffs],
    );
    const [showAllPending, setShowAllPending] = useState(false);
    const visiblePending = showAllPending ? pendingHandoffs : pendingHandoffs.slice(0, PENDING_SHOWN);

    const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
        setForm((current) => ({ ...current, [key]: value }));
    };

    const handleModuleChange = (action: string) => {
        const option = MODULE_OPTIONS.find((item) => item.action === action);
        setForm((current) => ({
            ...current,
            action,
            moduleLabel: option?.label ?? current.moduleLabel,
        }));
    };

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError(null);
        setIsSaving(true);
        try {
            const now = new Date();
            await db.sissHandoffs.add({
                id: crypto.randomUUID(),
                patientId,
                action: form.action,
                moduleLabel: form.moduleLabel,
                reason: optionalValue(form.reason),
                startedAt: now,
                completedAt: form.outcome === 'started' ? undefined : now,
                outcome: form.outcome,
                nextAction: optionalValue(form.nextAction),
                notes: optionalValue(form.notes),
                createdAt: now,
                updatedAt: now,
            });
            setForm(emptyForm());
            setIsFormOpen(false);
        } catch (submitError) {
            setError(writeFailureMessage(submitError, 'Passaggio SISS non salvato. Riprova.'));
        } finally {
            setIsSaving(false);
        }
    };

    const deleteItem = async (item: SissHandoffEvent) => {
        setError(null);
        try {
            const sissPrecondition = captureSissHandoffWritePrecondition(item);
            const { confirmed } = await confirm({
                title: `Eliminare la voce SISS "${item.moduleLabel}"?`,
                confirmLabel: 'Elimina',
                tone: 'danger'
            });
            if (!confirmed) return;
            await db.sissHandoffs.delete(sissPrecondition.id, { sissPrecondition });
        } catch {
            setError('Eliminazione non riuscita. La voce potrebbe essere cambiata: ricarica il diario prima di riprovare.');
        }
    };

    const createButton = <Button {...tooltipProps('Apre o chiude il modulo per annotare un passaggio SISS')} ref={createRef} variant="text" disabled={isSaving} aria-expanded={isFormOpen} aria-controls={formId}
        onClick={() => { setIsFormOpen(value => !value); }}><Plus size={16} aria-hidden />Registra passaggio</Button>;
    const content = (
        <section className={styles.register}>
            {!embedded ? <div className={styles.toolbar}><h2>Diario locale dei passaggi</h2>{createButton}</div> : null}
            <p className={local.caption}>Registro locale: l’atto regionale e il suo esito si verificano nel portale ufficiale.</p>
            {visiblePending.map((item) => <PendingHandoffClosure key={item.id} handoff={item} formOpen={isFormOpen} />)}
            {pendingHandoffs.length > PENDING_SHOWN && !showAllPending ? (
                <Button {...tooltipProps('Mostra tutti i passaggi in attesa')} variant="text" className="mb-4" onClick={() => setShowAllPending(true)}>
                    {formatCountLabel(pendingHandoffs.length - PENDING_SHOWN, 'Mostra un altro passaggio aperto', 'Mostra altri {count} passaggi aperti', { template: true })}
                </Button>
            ) : null}

            <div id={formId} hidden={!isFormOpen}>
            {isFormOpen && (
                <form ref={formRef} onSubmit={handleSubmit} aria-label="Registra passaggio locale" className={styles.form}>
                    <div className="grid gap-3 md:grid-cols-2">
                        <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                            Modulo
                            <select className="input-field" value={form.action} onChange={(event) => handleModuleChange(event.target.value)}>
                                {MODULE_OPTIONS.map((item) => <option key={item.action} value={item.action}>{item.label}</option>)}
                            </select>
                        </label>
                        <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                            Esito
                            <select className="input-field" value={form.outcome} onChange={(event) => updateForm('outcome', event.target.value as SissHandoffOutcome)}>
                                {OUTCOME_OPTIONS.map((item) => <option key={item.value} value={item.value}>{item.label}</option>)}
                            </select>
                        </label>
                        <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)] md:col-span-2">
                            Perché ho aperto il portale
                            <input className="input-field" value={form.reason} onChange={(event) => updateForm('reason', event.target.value)} placeholder="Verifica anagrafica, prescrizione, consultazione FSE..." />
                        </label>
                        <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                            Cosa va ricordato
                            <textarea className="input-field min-h-24" value={form.notes} onChange={(event) => updateForm('notes', event.target.value)} />
                        </label>
                        <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                            Prossima azione
                            <textarea className="input-field min-h-24" value={form.nextAction} onChange={(event) => updateForm('nextAction', event.target.value)} />
                        </label>
                    </div>
                    {error ? <p className="mt-3 text-xs font-semibold text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</p> : null}
                    <div className="mt-4 flex flex-wrap justify-end gap-3">
                        <Button {...tooltipProps('Chiude il modulo senza registrare')} variant="secondary" disabled={isSaving} onClick={() => { setIsFormOpen(false); createRef.current?.focus(); }}>Annulla</Button>
                        <Button {...tooltipProps('Registra il passaggio nel diario locale')} type="submit" disabled={isSaving}>
                            {isSaving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                            Salva voce
                        </Button>
                    </div>
                </form>
            )}
            </div>

            {error && !isFormOpen ? <p className="mb-3 text-xs font-semibold text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</p> : null}

            {handoffs !== undefined && handoffsError ? <ViewState state="error" title="Impossibile aggiornare i passaggi SISS." action={{ label: 'Riprova', onClick: refreshHandoffs }} /> : null}
            {!handoffs ? (handoffsError
                ? <ViewState state="error" title="Impossibile leggere i passaggi SISS." action={{ label: 'Riprova', onClick: refreshHandoffs }} />
                : <p className={styles.empty} role="status">Caricamento del diario locale…</p>) : handoffs.length === 0 ? (
                <p className={styles.empty}>Nessun passaggio SISS registrato per questo paziente.</p>
            ) : (
                <table className={`${styles.table} ${styles.therapyTable}`}>
                    <thead><tr><th>Passaggio</th><th>Esito dichiarato</th><th>Azioni</th></tr></thead>
                    <tbody>{handoffs.slice(0, 6).map(item => <tr key={item.id} data-siss-handoff-id={item.id}>
                        <td><strong>{item.moduleLabel}</strong><small className="lume-registro">{formatDate(item.startedAt)}</small>
                            <Disclosure title="Dettagli del passaggio">
                                {item.reason ? <p className="mt-2"><PrivacyBlur>{item.reason}</PrivacyBlur></p> : null}
                                {item.notes ? <p className="mt-2"><PrivacyBlur>{item.notes}</PrivacyBlur></p> : null}
                                {item.nextAction ? <p className="mt-2">Prossimo passo: <PrivacyBlur>{item.nextAction}</PrivacyBlur></p> : null}
                                {!item.reason && !item.notes && !item.nextAction ? <p className={local.caption}>Nessun dettaglio registrato.</p> : null}
                            </Disclosure>
                        </td>
                        <td>{outcomeLabel(item.outcome)}</td>
                        <td><PatientSheetMenu label={`Azioni passaggio ${item.moduleLabel}`}
                            trigger={props => <Button {...tooltipProps('Altre azioni sul passaggio')} {...props} variant="icon" aria-label={`Azioni passaggio ${item.moduleLabel}`}><MoreHorizontal size={16} aria-hidden /></Button>}>
                            <button {...tooltipProps('Sposta nel cestino questo passaggio')} type="button" role="menuitem" onClick={() => void deleteItem(item)}>Elimina passaggio SISS</button>
                        </PatientSheetMenu></td>
                    </tr>)}</tbody>
                </table>
            )}
        </section>
    );
    return embedded ? <CollapsibleSection title="Diario locale dei passaggi"
        count={handoffs ? formatCountLabel(handoffs.length, 'passaggio', 'passaggi') : undefined}
        headerAction={createButton} defaultOpen={isFormOpen} keepMounted surfaceClassName={styles.therapySection}>
        {content}
    </CollapsibleSection> : content;
}

function PendingHandoffClosure({ handoff, formOpen }: { handoff: SissHandoffEvent; formOpen: boolean }) {
    const precondition = useRef<SissHandoffWritePrecondition | null>(null);
    const [notes, setNotes] = useState('');
    const [nextAction, setNextAction] = useState('');
    const [outcome, setOutcome] = useState<SissHandoffOutcome>('completed');
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const dirty = Boolean(notes || nextAction || outcome !== 'completed');
    useRuntimeTwinPendingForm(dirty);

    const beginDraft = () => {
        try {
            precondition.current = resolveSissHandoffDraftPrecondition(precondition.current, handoff);
            return true;
        } catch (draftError) {
            setError(writeFailureMessage(draftError, 'Ricarica il diario SISS prima di modificare questa voce.'));
            return false;
        }
    };

    const close = async () => {
        setError(null);
        setIsSaving(true);
        try {
            const sissPrecondition = resolveSissHandoffDraftPrecondition(precondition.current, handoff);
            // La data di chiusura la mette il server: il momento del passaggio non dipende dall'orologio del browser.
            await db.sissHandoffs.update(sissPrecondition.id, {
                outcome,
                nextAction: optionalValue(nextAction),
                notes: optionalValue(notes),
                updatedAt: new Date(),
            }, { sissPrecondition });
            precondition.current = null;
            setNotes('');
            setNextAction('');
            setOutcome('completed');
        } catch (submitError) {
            setError(writeFailureMessage(submitError, 'Chiusura non salvata. Il passaggio potrebbe essere cambiato: ricarica il diario e riprova.'));
        } finally {
            setIsSaving(false);
        }
    };

    const title = `${handoff.moduleLabel} aperto ${formatDate(handoff.startedAt)}`;
    return (
        <div className={local.pending} role="group" aria-label={`Chiusura del passaggio ${title}`}>
            <div className="flex flex-col gap-3 md:flex-row md:items-start md:justify-between">
                <div>
                    <p className="text-xs font-semibold uppercase tracking-[0.08em] text-[color:color-mix(in_srgb,var(--lume-signal-warning)_60%,var(--lume-ink))]">Da chiudere</p>
                    <h3 className="mt-1 text-sm font-semibold text-[color:var(--lume-ink)]">{title}</h3>
                    {handoff.reason ? (
                        <p className="mt-1 text-xs leading-5 text-[color:var(--lume-ink-muted)]"><PrivacyBlur>{handoff.reason}</PrivacyBlur></p>
                    ) : null}
                </div>
                <select
                    className="input-field h-10 max-w-44" aria-label="Esito del passaggio aperto"
                    value={outcome}
                    onChange={(event) => { if (beginDraft()) setOutcome(event.target.value as SissHandoffOutcome); }}
                >
                    {OUTCOME_OPTIONS.filter((item) => item.value !== 'started').map((item) => (
                        <option key={item.value} value={item.value}>{item.label}</option>
                    ))}
                </select>
            </div>
            <div className="mt-3 grid gap-3 md:grid-cols-2">
                <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                    Cosa va ricordato
                    <textarea className="input-field min-h-20" value={notes} onChange={(event) => { if (beginDraft()) setNotes(event.target.value); }} />
                </label>
                <label className="space-y-1 text-xs font-semibold text-[color:var(--lume-ink-muted)]">
                    Prossima azione
                    <textarea className="input-field min-h-20" value={nextAction} onChange={(event) => { if (beginDraft()) setNextAction(event.target.value); }} />
                </label>
            </div>
            {error ? <p role="alert" className="mt-3 text-xs font-semibold text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</p> : null}
            <Button {...tooltipProps('Registra l’esito e chiude il passaggio')} variant={formOpen ? 'secondary' : dirty ? 'primary' : 'text'}
                disabled={isSaving} onClick={() => void close()} className="mt-3">
                {isSaving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <CheckCircle2 className="h-4 w-4" />}
                Chiudi passaggio
            </Button>
        </div>
    );
}
