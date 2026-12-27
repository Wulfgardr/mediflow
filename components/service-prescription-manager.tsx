'use client';

import { Button } from '@/components/ui/button';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { PatientSheetMenu } from '@/components/patient-sheet-menu';
import { CollapsibleSection } from '@/components/kree8/collapsible-section';
import { ViewState } from '@/components/ui/view-state';
import { Disclosure } from '@/components/disclosure';
import { formatCountLabel } from '@/lib/format-count';
import { isServicePrescriptionForwardStep, isServicePrescriptionTransitionAllowed } from '@/lib/clinical-status-transitions';
import styles from './clinical-register.module.css';
import { type FormEvent, type ReactNode, useEffect, useId, useMemo, useRef, useState } from 'react';
import {
    LoaderCircle,
    MoreHorizontal,
    Plus,
} from 'lucide-react';
import {
    db,
    type ServicePrescription,
    type ServicePrescriptionCategory,
    type ServicePrescriptionItem,
    type ServicePrescriptionItemMatchStatus,
    type ServicePrescriptionPriority,
    type ServicePrescriptionStatus,
} from '@/lib/db';
import { notifyDbChange } from '@/lib/live-query';
import { LOCKED_FIELD_WRITE_MESSAGE } from '@/lib/locked-field-write-admission';
import { writeFailureMessage } from '@/lib/write-failure-message';
import { submitServicePrescriptionWithItems, type ServicePrescriptionWithItemsDraft, type ServicePrescriptionWithItemsOutcome } from '@/lib/service-prescription-set-client';
import { useConfirm } from '@/components/ui/confirm-dialog';
import { DocumentReferenceChip } from '@/components/document-reference-chip';
import { Badge } from '@/components/ui/badge';
import { useRuntimeTwinPendingForm } from '@/components/runtime-twin-design';
import {
    catalogMatchStatusSignal,
    type SemanticSignal,
} from '@/lib/ui-semantic-signal';

import type { useServiceRegister } from '@/lib/hooks/use-patient-registers';
import { tooltipProps } from '@/lib/ui/tooltip';

type Props = {
    clearIssue?: (id: string) => void;
    register: ReturnType<typeof useServiceRegister>;
    patientId: string;
    embedded?: boolean;
    surfaceClassName?: string;
    before?: ReactNode;
};

type FormState = {
    prescribedAt: string;
    status: ServicePrescriptionStatus;
    category: ServicePrescriptionCategory;
    priority: ServicePrescriptionPriority;
    codeSystem: string;
    serviceCode: string;
    serviceName: string;
    clinicalQuestion: string;
    provider: string;
    scheduledAt: string;
    performedAt: string;
    reportReceivedAt: string;
    outcomeNote: string;
    requestReference: string;
    source: 'manual' | 'document_review';
    documentRefs: string;
    notes: string;
    itemsText: string;
};

const STATUS_OPTIONS: Array<{ value: ServicePrescriptionStatus; label: string }> = [
    { value: 'prescribed', label: 'Prescritta' },
    { value: 'booked', label: 'Prenotata' },
    { value: 'performed', label: 'Eseguita' },
    { value: 'report_received', label: 'Referto ricevuto' },
    { value: 'cancelled', label: 'Annullata' },
];

const CATEGORY_OPTIONS: Array<{ value: ServicePrescriptionCategory; label: string }> = [
    { value: 'lab', label: 'Laboratorio' },
    { value: 'imaging', label: 'Imaging' },
    { value: 'visit', label: 'Visita' },
    { value: 'rehab', label: 'Riabilitazione' },
    { value: 'screening', label: 'Screening' },
    { value: 'procedure', label: 'Procedura' },
    { value: 'other', label: 'Altro' },
];

const PRIORITY_OPTIONS: Array<{ value: ServicePrescriptionPriority; label: string }> = [
    { value: 'routine', label: 'Routine' },
    { value: 'P', label: 'Programmata (P)' },
    { value: 'D', label: 'Differibile (D)' },
    { value: 'B', label: 'Breve (B)' },
    { value: 'U', label: 'Urgente (U)' },
    { value: 'unknown', label: 'Non indicata' },
];

function todayInputValue(): string {
    // the form asks for the operator's calendar day, not the UTC day.
    const today = new Date();
    return `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
}

function emptyForm(): FormState {
    return {
        prescribedAt: todayInputValue(),
        status: 'prescribed',
        category: 'visit',
        priority: 'routine',
        codeSystem: '',
        serviceCode: '',
        serviceName: '',
        clinicalQuestion: '',
        provider: '',
        scheduledAt: '',
        performedAt: '',
        reportReceivedAt: '',
        outcomeNote: '',
        requestReference: '',
        source: 'manual',
        documentRefs: '',
        notes: '',
        itemsText: '',
    };
}

function optionalValue(value: string): string | undefined {
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
}

function optionalDate(value: string): Date | undefined {
    return value ? new Date(value) : undefined;
}

function optionLabel<T extends string>(options: Array<{ value: T; label: string }>, value: T): string {
    return options.find((item) => item.value === value)?.label ?? value;
}

const CLOSED_STATUSES: readonly ServicePrescriptionStatus[] = ['performed', 'report_received', 'cancelled'];
const COMPLETED_SERVICE_STATUSES = new Set<ServicePrescriptionStatus>(['performed', 'report_received']);
function serviceStatusSignal(value: ServicePrescriptionStatus): SemanticSignal {
    return COMPLETED_SERVICE_STATUSES.has(value) ? 'success' : 'neutral';
}

const steps = [
    { status: 'booked', date: 'scheduledAt', label: 'Prenotazione', action: 'Segna prenotata', tip: 'Registra la prenotazione' },
    { status: 'performed', date: 'performedAt', label: 'Esecuzione', action: 'Segna eseguita', tip: 'Registra che la prestazione è stata eseguita' },
    { status: 'report_received', date: 'reportReceivedAt', label: 'Referto', action: 'Referto ricevuto', tip: 'Registra l’arrivo del referto' },
] as const;

const MATCH_LABELS: Partial<Record<ServicePrescriptionItemMatchStatus, string>> = { matched: 'match', candidate: 'candidato', manual: 'manuale' };

const PRIORITY_SIGNALS: Partial<Record<ServicePrescriptionPriority, SemanticSignal>> = { U: 'critical', B: 'warning' };

function parseDocumentRefs(value: string | undefined): string[] {
    if (!value?.trim()) return [];
    try {
        const parsed = JSON.parse(value);
        return Array.isArray(parsed)
            ? parsed.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            : [value];
    } catch {
        return value
            .split(/\n|,/)
            .map((item) => item.trim())
            .filter(Boolean);
    }
}

function formatDate(value: Date | string | null | undefined): string | null {
    if (!value) return null;
    const parsed = value instanceof Date ? value : new Date(value);
    if (Number.isNaN(parsed.getTime())) return null;
    return parsed.toLocaleDateString('it-IT');
}

export function parseItemDrafts(value: string, fallbackName: string): Array<{ serviceName: string; serviceCode?: string }> {
    const lines = value
        .split(/\n|;/)
        .map((line) => line.trim())
        .filter(Boolean);
    const source = lines.length > 0 ? lines : [fallbackName.trim()].filter(Boolean);
    return source.map((line) => {
        const match = line.match(/^(?!\d+(?:[.,]\d+)?-[A-Za-z])([A-Za-z0-9._/-]{2,})\s+(.+)$/);
        const looksLikeCode = Boolean(match?.[1] && /[0-9._/-]/.test(match[1]));
        return match && looksLikeCode
            ? { serviceCode: match[1].trim(), serviceName: match[2].trim() }
            : { serviceName: line };
    });
}

const ABANDONED_UNCONFIRMED_MESSAGE = 'Salvataggio non confermato. Controlla l’elenco prima di inserire di nuovo la prestazione.';

function servicePrescriptionFailureMessage(outcome: Exclude<ServicePrescriptionWithItemsOutcome, { kind: 'saved' }>): string {
    if (outcome.kind === 'notSent') return writeFailureMessage(outcome.error, 'Prestazione non salvata. Controlla i dati e riprova.');
    if (outcome.kind === 'unconfirmed') return 'Esito del salvataggio non confermato.';
    return outcome.lockedField ? LOCKED_FIELD_WRITE_MESSAGE : `Prestazione non salvata: ${outcome.message}.`;
}

function buildServicePrescriptionDraft(patientId: string, form: FormState): ServicePrescriptionWithItemsDraft {
    const prescriptionId = crypto.randomUUID();
    const itemDrafts = parseItemDrafts(form.itemsText, form.serviceName);
    const inheritedServiceCode = itemDrafts.length === 1 ? optionalValue(form.serviceCode) : undefined;
    const now = new Date();
    const shared = {
        patientId, status: form.status, category: form.category,
        scheduledAt: optionalDate(form.scheduledAt), performedAt: optionalDate(form.performedAt), reportReceivedAt: optionalDate(form.reportReceivedAt),
        outcomeNote: optionalValue(form.outcomeNote), version: 1, createdAt: now, updatedAt: now,
    };
    return {
        prescription: {
            ...shared,
            id: prescriptionId,
            prescribedAt: new Date(form.prescribedAt),
            priority: form.priority,
            codeSystem: optionalValue(form.codeSystem),
            serviceCode: optionalValue(form.serviceCode),
            serviceName: form.serviceName.trim(),
            clinicalQuestion: optionalValue(form.clinicalQuestion),
            provider: optionalValue(form.provider),
            requestReference: optionalValue(form.requestReference),
            source: form.source,
            documentRefs: optionalValue(form.documentRefs),
            notes: optionalValue(form.notes),
        },
        items: itemDrafts.map((itemDraft, ordinal) => {
            const serviceCode = itemDraft.serviceCode ?? inheritedServiceCode;
            return { ...shared, id: crypto.randomUUID(), prescriptionId, ordinal, serviceCode, serviceName: itemDraft.serviceName,
                codeSystem: serviceCode ? optionalValue(form.codeSystem) : undefined, matchStatus: serviceCode ? 'manual' : 'unmatched' };
        }),
    };
}

function singleClick(action: () => void) {
    return (event: { detail: number }) => { if (event.detail < 2) action(); };
}

type ReportIssue = { error: string; reopen: boolean };
type ReportNotice = { id: string; prescribedAt?: Date | undefined; position?: number | undefined; message?: string | undefined };
export type ReportFeedback = {
    onNotice?: (notice: ReportNotice) => void;
    onIssue?: (id: string, issue: ReportIssue) => void;
    clearIssue?: ((id: string) => void) | undefined;
};

function pendingIssue(item: ServicePrescriptionItem, issue?: ReportIssue) {
    return item.status !== 'cancelled' && issue?.reopen === (item.status === 'report_received') ? issue.error : null;
}

export function useReportFeedback(items: ReadonlyMap<string, ServicePrescriptionItem>, register: Props['register']) {
    const [notice, onNotice] = useState<ReportNotice>();
    const [issues, setIssues] = useState<Record<string, ReportIssue>>({});
    const clearIssue = (id: string) => {
        onNotice(previous => previous?.id === id && previous.message ? undefined : previous);
        setIssues(previous => { const next = { ...previous }; delete next[id]; return next; });
    };
    const feedback = { onNotice, clearIssue, onIssue: (id: string, issue: ReportIssue) => setIssues(previous => ({ ...previous, [id]: issue })) };
    const received = notice && items.get(notice.id);
    const alerts = Array.from(items.values()).filter(item => pendingIssue(item, issues[item.id]));
    if (alerts.length < Object.keys(issues).length) setIssues(Object.fromEntries(alerts.map(item => [item.id, issues[item.id]!])));
    const active = Boolean(register.error || alerts.length || received);
    const content = <>
        <ReportConfirmation item={received} notice={received && notice} {...feedback} />
        {alerts.map(item => <div role="alert" key={item.id}><PrivacyBlur>{item.serviceName}</PrivacyBlur>. {issues[item.id]?.error}</div>)}
        {Boolean(register.error) && <div role="alert">Impossibile aggiornare gli esami. <Button variant="text" onClick={register.refresh}>Riprova</Button></div>}
    </>;
    return { feedback, active, content };
}

function focusText(node: HTMLElement | null) { node?.focus(); }

type ReportPast = { status: ServicePrescriptionStatus; reportReceivedAt: string | null };
type ReportQuestion = { version: number; pasts: ReportPast[]; chosen: ReportPast | null };

function pastLabel({ status, reportReceivedAt }: ReportPast, pasts: readonly ReportPast[]) {
    const day = formatDate(reportReceivedAt);
    const twins = pasts.filter(past => past.status === status && formatDate(past.reportReceivedAt) === day).length > 1;
    return optionLabel(STATUS_OPTIONS, status) + (day ? `, data del referto ${twins ? new Date(reportReceivedAt!).toLocaleString('it-IT') : day}` : '');
}

export function ReportConfirmation({ item, notice, ...feedback }: ReportFeedback & { item?: ServicePrescriptionItem | undefined; notice?: ReportNotice | undefined }) {
    return <div role="status">{notice?.message ?? (item?.status === 'report_received' && <>
        <span key={item.id} tabIndex={-1} ref={focusText}>Referto ricevuto per <PrivacyBlur>{item.serviceName}</PrivacyBlur>, voce {notice?.position}</span>
        <ReportAction key={item.id + '-undo'} item={item} position={notice?.position} prescribedAt={notice?.prescribedAt} {...feedback} />
    </>)}</div>;
}

export function ReportAction({ item, onNotice, onIssue, clearIssue, position, prescribedAt }: ReportFeedback & {
    item: ServicePrescriptionItem; position?: number | undefined; prescribedAt?: Date | undefined;
}) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const [attempt, setAttempt] = useState<{ id: string; version?: number; issue?: ReportIssue; message?: ReactNode; question?: ReportQuestion }>();
    const groupId = useId();
    const current = attempt?.id === item.id ? attempt : undefined;
    const saving = current?.version === item.version;
    const reopen = item.status === 'report_received';
    const question = reopen && current?.question?.version === item.version ? current.question : undefined;
    const error = pendingIssue(item, current?.issue);
    if (current?.issue && !error) setAttempt(undefined);
    const messageVisible = current?.version !== undefined && item.version <= current.version + 1;
    const suffix = (position ? `, voce ${position}` : '') + (prescribedAt ? `, ricetta del ${formatDate(prescribedAt)}` : '');
    const name = (isPrivacyMode ? 'prestazione' : item.serviceName) + suffix;
    const label = saving ? 'Salvataggio…' : reopen ? 'Riapri' : 'Referto ricevuto';
    function fail(error: string) {
        const issue = { error, reopen };
        setAttempt({ id: item.id, issue });
        onIssue?.(item.id, issue);
    }
    async function submit() {
        setAttempt({ id: item.id, version: item.version });
        clearIssue?.(item.id);
        try {
            const response = await fetch(`/api/service-prescription-items/${encodeURIComponent(item.id)}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ version: item.version, patientId: item.patientId, reportAction: reopen ? 'reopen' : 'receive', reopenAs: question?.chosen }),
            });
            if (response.status === 409) {
                const refused = await response.json();
                if (refused.code !== 'report_reopen_uncertain') return fail('Questa attesa è cambiata. Rileggi la prescrizione.');
                return setAttempt({ id: item.id, question: { version: item.version, pasts: refused.alternatives, chosen: null } });
            }
            const result = response.ok && await response.json();
            if (result.success !== true) throw new Error('report_unconfirmed');
            let message;
            if (reopen) {
                const status = STATUS_OPTIONS.find(option => option.value === result.reopenedAs);
                if (!status) throw new Error('reopen_unconfirmed');
                const date = formatDate(item.reportReceivedAt), restored = formatDate(result.reportReceivedAt);
                message = `Riaperta come ${status.label}.` + (restored === date ? '' : restored ? ` Data del referto: ${restored}.` : ` Tolta la data del referto ${date}.`);
            }
            setAttempt({ id: item.id, version: item.version, message: message ?? <>Referto ricevuto per <PrivacyBlur>{item.serviceName}</PrivacyBlur>{suffix}.</> });
            onNotice?.({ id: item.id, prescribedAt, position, message });
        } catch (reason) {
            fail(writeFailureMessage(reason, 'Modifica non confermata. Rileggi la prescrizione prima di riprovare.'));
        } finally {
            notifyDbChange('service_prescriptions');
            notifyDbChange('service_prescription_items');
        }
    }
    return <div className="inline has-[fieldset]:order-last has-[fieldset]:w-full">
        {question && <fieldset className="mx-0 mb-0 mt-2 grid min-w-0 border-0 p-0">
            <legend className="mb-1 font-medium" tabIndex={-1} ref={focusText}>Dopo un ripristino ci sono più versioni di questa voce. Com’era prima del referto?</legend>
            {question.pasts.map(past => <label key={`${past.status} ${past.reportReceivedAt}`} className={styles.choice}>
                <input {...tooltipProps('Scegli com’era la voce prima del referto')} type="radio" name={groupId} checked={question.chosen === past}
                    onChange={() => setAttempt({ id: item.id, question: { ...question, chosen: past } })} />
                <span>{pastLabel(past, question.pasts)}</span></label>)}
        </fieldset>}
        {item.status !== 'cancelled' && <Button variant="text" disabled={saving || question?.chosen === null}
            onClick={singleClick(() => void submit())}
            aria-label={`${label}${!saving && !reopen ? ' per' : ''} ${name}`}>{label}</Button>}
        {!onIssue && error && <span role="alert">{error}</span>}
        {!onNotice && <span role="status">{messageVisible && current?.message && <span ref={focusText} tabIndex={-1}>{current.message}</span>}</span>}
    </div>;
}

export default function ServicePrescriptionManager({ patientId, register, clearIssue, embedded = false, surfaceClassName = 'patient-detail-section', before }: Props) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const confirm = useConfirm();
    const [isFormOpen, setIsFormOpen] = useState(false);
    const [isSaving, setIsSaving] = useState(false);
    const [error, setError] = useState<string | null>(null);
    const [confirmation, setConfirmation] = useState('');
    const [unconfirmedDraft, setUnconfirmedDraft] = useState<ServicePrescriptionWithItemsDraft | null>(null);
    const [form, setForm] = useState<FormState>(() => emptyForm());
    const formId = useId();
    const creationRef = useRef<HTMLButtonElement>(null);
    const formRef = useRef<HTMLFormElement>(null);
    const wasFormOpen = useRef(false);
    useEffect(() => {
        if (isFormOpen) formRef.current?.querySelector<HTMLInputElement>('input')?.focus();
        else if (wasFormOpen.current) creationRef.current?.focus();
        wasFormOpen.current = isFormOpen;
    }, [isFormOpen]);

    /* the conditional form's open state is the pending-form signal. */
    useRuntimeTwinPendingForm(isFormOpen);

    const { data, error: prescriptionsError, refresh: refreshPrescriptions } = register;
    const prescriptions = useMemo(() => data?.filter(item => item.patientId === patientId)
        .sort((left, right) => new Date(right.prescribedAt).getTime() - new Date(left.prescribedAt).getTime()), [data, patientId]);
    const prescriptionItems = useMemo(() => register.items?.filter(item => item.patientId === patientId)
        .sort((left, right) => left.ordinal - right.ordinal), [register.items, patientId]);

    const itemsByPrescription = useMemo(() => Map.groupBy(prescriptionItems ?? [], item => item.prescriptionId), [prescriptionItems]);

    const parsedItemsPreview = useMemo(
        () => parseItemDrafts(form.itemsText, form.serviceName),
        [form.itemsText, form.serviceName],
    );

    /*
     * «Cosa resta da fare»: l'eseguita è chiusa. Gli open loop di
     * lib/patient-open-loops.ts la tengono aperta finché manca il referto (WUL-799).
     */
    const openCount = prescriptions?.filter(item => !CLOSED_STATUSES.includes(item.status)).length ?? 0;
    const reportCount = prescriptions?.filter(item => item.status === 'report_received').length ?? 0;

    const updateForm = <K extends keyof FormState>(key: K, value: FormState[K]) => {
        setForm((current) => ({ ...current, [key]: value }));
    };

    const dateField = (key: 'prescribedAt' | typeof steps[number]['date'], label: string) =>
        <label key={key} className="block"><span className="mf-field-label">{label}</span>
            <input className="mf-input lume-registro" type="date" value={form[key]} onChange={event => updateForm(key, event.target.value)} />
        </label>;
    const textField = (key: 'codeSystem' | 'serviceCode' | 'provider' | 'requestReference' | 'documentRefs', label: string, placeholder: string) =>
        <label className="block"><span className="mf-field-label">{label}</span>
            <input className={['provider', 'documentRefs'].includes(key) ? 'mf-input' : 'mf-input lume-registro'}
                value={form[key]} onChange={event => updateForm(key, event.target.value)} placeholder={placeholder} />
        </label>;
    const notesField = (key: 'clinicalQuestion' | 'outcomeNote' | 'notes', label: string, placeholder?: string) =>
        <label className="block md:col-span-2"><span className="mf-field-label">{label}</span>
            <textarea className="mf-textarea min-h-20" value={form[key]} onChange={event => updateForm(key, event.target.value)} placeholder={placeholder} />
        </label>;
    function choice<K extends 'status' | 'category' | 'priority'>(key: K, label: string, options: { value: FormState[K]; label: string }[]) {
        return <label className="block"><span className="mf-field-label">{label}</span>
            <select className="mf-input" value={form[key]} onChange={event => {
                const option = options.find(row => row.value === event.target.value);
                if (option) updateForm(key, option.value);
            }}>{options.map(item => <option key={item.value} value={item.value}>{item.label}</option>)}</select>
        </label>;
    }

    const handleSubmit = async (event: FormEvent<HTMLFormElement>) => {
        event.preventDefault();
        setError(null);

        if (!form.serviceName.trim()) {
            setError('Indica il nome della prestazione.');
            return;
        }

        const draft = unconfirmedDraft ?? buildServicePrescriptionDraft(patientId, form);
        setIsSaving(true);
        const outcome = await submitServicePrescriptionWithItems(draft);
        setIsSaving(false);
        setUnconfirmedDraft(outcome.kind === 'unconfirmed' ? draft : outcome.kind === 'saved' ? null : unconfirmedDraft);
        if (outcome.kind !== 'saved') return setError(servicePrescriptionFailureMessage(outcome));
        setForm(emptyForm());
        setIsFormOpen(false);
    };

    const abandonForm = () => {
        if (unconfirmedDraft) {
            setUnconfirmedDraft(null);
            setForm(emptyForm());
            setError(ABANDONED_UNCONFIRMED_MESSAGE);
            notifyDbChange('service_prescriptions');
            notifyDbChange('service_prescription_items');
        }
        setIsFormOpen(false);
    };

    const updatePrescriptionAndItems = async (item: ServicePrescription,
        update: Pick<ServicePrescription, 'status' | 'scheduledAt' | 'performedAt' | 'reportReceivedAt'>) => {
        const children = itemsByPrescription.get(item.id) ?? [];
        const changes = { ...update, version: item.version, items: children.map(({ id, version }) => ({ id, version })) };
        setError(null);
        setConfirmation('');
        try {
            const response = await fetch(`/api/service-prescriptions/${encodeURIComponent(item.id)}`, {
                method: 'PUT', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(changes),
            });
            if (response.status === 409 && (await response.json()).code !== 'all_items_cancelled') return setError('La ricetta è cambiata altrove. Rileggi le voci.');
            const result = response.ok && await response.json();
            if (result.success !== true) throw new Error('status_unconfirmed');
            if (update.status === 'cancelled') {
                const count = result.retained;
                if (!Array.isArray(result.retainedIds) || result.retainedIds.length !== count) throw new Error('count_unconfirmed');
                const kept = children.filter(child => result.retainedIds.includes(child.id));
                if (kept.length !== count) throw new Error('items_unconfirmed');
                const reasons = kept.map(child => child.serviceName + (child.status === 'performed' ? ' risulta già eseguito' : ' ha già un risultato'));
                setConfirmation(count === 0 ? 'Ricetta annullata.' : count === 1 ? `${reasons[0]} e resta sulla ricetta.` : `Restano ${count} voci. ${reasons.join('. ')}.`);
            }
        } catch (reason) {
            setError(writeFailureMessage(reason, update.status === 'report_received' && children.length && children.every(row => row.status === 'cancelled')
                ? 'Tutte le voci della ricetta sono annullate.' : 'Modifica non confermata. Rileggi la ricetta e le sue voci.'));
        } finally {
            notifyDbChange('service_prescriptions');
            notifyDbChange('service_prescription_items');
        }
    };

    const markStep = (item: ServicePrescription, { status, date: dateField }: typeof steps[number]) => {
        void updatePrescriptionAndItems(item, { status, [dateField]: item[dateField] ?? new Date() });
    };

    const deleteItem = async (item: ServicePrescription) => {
        setError(null);
        const reviewed = (itemsByPrescription.get(item.id) ?? []).map(({ id, version }) => ({ id, version }));
        const { confirmed } = await confirm({
            title: <>Eliminare la prestazione &quot;<PrivacyBlur>{item.serviceName}</PrivacyBlur>&quot;?</>,
            message: 'La prestazione e le sue voci verranno rimosse dalla cartella del paziente.',
            confirmLabel: 'Elimina',
            tone: 'danger'
        });
        if (!confirmed) return;
        try {
            await db.servicePrescriptions.delete(item.id, { version: item.version, prescriptionItems: reviewed });
        } catch {
            setError('Eliminazione non confermata. Rileggi la prestazione e le sue voci prima di riprovare.');
            notifyDbChange('service_prescriptions');
        } finally {
            notifyDbChange('service_prescription_items');
        }
    };

    const count = prescriptions === undefined ? undefined : `${formatCountLabel(prescriptions.length, 'prestazione totale', 'prestazioni totali')} · ${formatCountLabel(prescriptions.filter(item => item.status === 'cancelled').length, 'annullata', 'annullate')}`;
    const newButton = <Button {...tooltipProps('Apre o chiude il modulo per una nuova prestazione')} ref={creationRef} variant="text" aria-expanded={isFormOpen} aria-controls={formId}
        onClick={() => setIsFormOpen(value => !value)}>Nuova prestazione</Button>;
    const content = (
        <section className={styles.register}>
            {before}
            {!embedded && <header className={styles.therapyHeading}><h2>Prestazioni prescritte <span>{count}</span></h2>{newButton}</header>}
            {prescriptions && prescriptions.length > 0 ? <p className={styles.muted}>
                {prescriptionItems !== undefined ? <>{formatCountLabel(prescriptionItems.length, 'voce di dettaglio', 'voci di dettaglio')} · </> : null}
                {formatCountLabel(openCount, 'prestazione aperta', 'prestazioni aperte')} · {formatCountLabel(reportCount, 'referto ricevuto', 'referti ricevuti')}
            </p> : null}

            <div id={formId} hidden={!isFormOpen}>
            {isFormOpen && (
                <form ref={formRef} aria-label="Nuova prestazione"
                    onSubmit={handleSubmit}
                    className={styles.form}
                >
                    <fieldset disabled={isSaving || unconfirmedDraft !== null} className="m-0 min-w-0 border-0 p-0">
                    <div className="grid gap-3 md:grid-cols-2">
                        <h3 className="md:col-span-2 type-section-heading">Prestazione e voci richieste</h3>
                        <label className="block md:col-span-2">
                            <span className="mf-field-label">Nome prestazione (raggruppa le voci) <span aria-hidden className="text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">*</span></span>
                            <input
                                className="mf-input"
                                value={form.serviceName}
                                onChange={(event) => updateForm('serviceName', event.target.value)}
                                placeholder="es. Esami ematochimici di controllo · Visita cardiologica · RX torace"
                                aria-required="true"
                            />
                        </label>
                        <label className="block md:col-span-2">
                            <span className="mf-field-label">Voci richieste - una per riga, opzionale CODICE NOME</span>
                            <textarea
                                className="mf-textarea min-h-28 type-code"
                                value={form.itemsText}
                                onChange={(event) => updateForm('itemsText', event.target.value)}
                                placeholder={`EMOCROMO\nD-DIMERO\nLDH\nAST\nALT\nVITAMINA D`}
                            />
                            <p className="mf-field-helper">
                                {form.itemsText.trim().length === 0
                                    ? 'Lascia vuoto per una singola voce con il nome della prestazione.'
                                    : `${formatCountLabel(parsedItemsPreview.length, 'voce pronta', 'voci pronte')} al salvataggio.`}
                            </p>
                        </label>
                        <h3 className="md:col-span-2 mt-1 border-t border-[color:var(--lume-rule)] pt-3 type-section-heading">Inquadramento e pianificazione</h3>
                        {dateField('prescribedAt', 'Data prescrizione')}
                        {choice('status', 'Stato', STATUS_OPTIONS)}
                        {choice('category', 'Categoria', CATEGORY_OPTIONS)}
                        {choice('priority', 'Classe di priorità', PRIORITY_OPTIONS)}
                        {notesField('clinicalQuestion', 'Quesito clinico', 'Motivazione e quesito alla base della richiesta')}
                    </div>
                    <Disclosure title="Codifica, prenotazione, referto e note" defaultOpen={form.status !== 'prescribed' || [form.requestReference, form.notes, ...steps.map(step => form[step.date])].some(Boolean)}>
                        <div className="grid gap-3 md:grid-cols-2">
                            {textField('codeSystem', 'Sistema codice', 'es. nomenclatore regionale, LOINC, SNOMED')}
                            {textField('serviceCode', 'Codice prestazione', 'es. 89.7')}
                            {textField('provider', 'Struttura / erogatore', 'es. Ambulatorio Cardiologia')}
                            {textField('requestReference', 'Riferimento ricetta / impegnativa', 'es. NRE / numero pratica')}
                            {steps.map(step => dateField(step.date, 'Data ' + step.label.toLowerCase()))}
                            <label className="block">
                                <span className="mf-field-label">Origine</span>
                                <select
                                    className="mf-input"
                                    value={form.source}
                                    onChange={(event) => updateForm('source', event.target.value === 'document_review' ? 'document_review' : 'manual')}
                                >
                                    <option value="manual">Manuale</option>
                                    <option value="document_review">Da documento revisionato</option>
                                </select>
                            </label>
                            {notesField('outcomeNote', 'Esito / sintesi referto', "Sintesi dell'esito utile per il decorso clinico")}
                            {textField('documentRefs', 'Allegati / riferimenti', 'Nome del file, codice dell’allegato o riferimento della pratica')}
                            {notesField('notes', 'Note operative')}
                        </div>
                    </Disclosure>
                    </fieldset>
                    <div className="mt-4 flex justify-end gap-3">
                        <button {...tooltipProps('Chiude il modulo senza registrare')}
                            type="button"
                            className="mf-button-secondary"
                            onClick={abandonForm}
                        >
                            Annulla
                        </button>
                        <button {...tooltipProps('Registra la prestazione nella scheda')}
                            type="submit"
                            className="mf-button-primary"
                            disabled={isSaving}
                        >
                            {isSaving ? <LoaderCircle className="h-4 w-4 animate-spin" /> : <Plus className="h-4 w-4" />}
                            {unconfirmedDraft ? 'Riprova' : 'Salva prestazione'}
                        </button>
                    </div>
                </form>
            )}
            </div>

            <div role="status">{confirmation}</div>
            {error && <p role="alert" className="mt-3 text-xs font-medium text-[color:color-mix(in_srgb,var(--lume-signal-critical)_60%,var(--lume-ink))]">{error}</p>}
            {prescriptions !== undefined && prescriptionsError ? <ViewState state="error" title="Impossibile aggiornare le prestazioni prescritte." action={{ label: 'Riprova', onClick: refreshPrescriptions }} /> : null}
            {!prescriptions ? (prescriptionsError
                ? <ViewState state="error" title="Impossibile leggere le prestazioni prescritte." action={{ label: 'Riprova', onClick: refreshPrescriptions }} />
                : <ViewState state="loading" title="Caricamento prescrizioni…" />) : prescriptions.length === 0 ? (
                <ViewState state="empty" title="Nessuna prestazione prescritta registrata." />
            ) : (
                <div className="min-w-0">
                    <table className={`${styles.table} ${styles.therapyTable}`}><thead><tr><th>Prestazione</th><th className={styles.secondaryColumn}>Prescritta il</th><th>Stato</th><th>Azioni</th></tr></thead><tbody>
                    {prescriptions.map((item) => {
                        const refs = parseDocumentRefs(item.documentRefs);
                        const isClosed = CLOSED_STATUSES.includes(item.status);
                        const [primary, ...others] = steps.filter(step => isServicePrescriptionForwardStep(item.status, step.status));
                        const canCancel = item.status !== 'cancelled' && isServicePrescriptionTransitionAllowed(item.status, 'cancelled');
                        const priority = item.priority ?? 'unknown';
                        const childItems = itemsByPrescription.get(item.id) ?? [];
                        const menuLabel = isPrivacyMode ? 'Azioni prestazione' : `Azioni prestazione ${item.serviceName}`;
                        return <tr key={item.id}>
                            <td><strong><PrivacyBlur>{item.serviceName}</PrivacyBlur></strong><small>{optionLabel(CATEGORY_OPTIONS, item.category)}{childItems.length > 0 ? ` · ${formatCountLabel(childItems.length, 'voce', 'voci')}` : ''}</small>
                                {item.serviceCode ? <small className="lume-code"><PrivacyBlur>{item.serviceCode}{item.codeSystem ? ` · ${item.codeSystem}` : ''}</PrivacyBlur></small> : null}
                                {[item.provider, item.requestReference, item.clinicalQuestion, item.outcomeNote, item.notes,
                                        childItems.length, refs.length, ...steps.map(step => item[step.date])].some(Boolean)
                                        ? <Disclosure className={styles.recordDetails} title="Dettagli, referti e documenti">
                                        <div className="mt-2 grid gap-2 text-sm text-[color:var(--lume-ink-muted)] md:grid-cols-2">
                                            {item.provider && (
                                                <p>
                                                    <span className="font-semibold text-[color:var(--lume-ink)]">Erogatore:</span> <PrivacyBlur>{item.provider}</PrivacyBlur>
                                                </p>
                                            )}
                                            {item.requestReference && (
                                                <p>
                                                    <span className="font-semibold text-[color:var(--lume-ink)]">Ricetta:</span> <PrivacyBlur>{item.requestReference}</PrivacyBlur>
                                                </p>
                                            )}
                                            {steps.map(({ label, date }) => item[date] && (
                                                <p key={label}>
                                                    <span className="font-semibold text-[color:var(--lume-ink)]">{label}:</span>{' '}
                                                    <span className="lume-registro">{formatDate(item[date])}</span>
                                                </p>
                                            ))}
                                            {item.clinicalQuestion && (
                                                <p className="md:col-span-2">
                                                    <span className="font-semibold text-[color:var(--lume-ink)]">Quesito:</span> <PrivacyBlur>{item.clinicalQuestion}</PrivacyBlur>
                                                </p>
                                            )}
                                        </div>
                                        {item.outcomeNote && (
                                            <p className="mt-2 text-sm leading-6 text-[color:var(--lume-ink-muted)]"><PrivacyBlur>{item.outcomeNote}</PrivacyBlur></p>
                                        )}
                                        {childItems.length > 0 && (
                                            <div className="mt-3 border-t border-[color:color-mix(in_srgb,var(--lume-ink)_12%,transparent)] pt-3">
                                                <h4 className="mb-2 type-section-heading">Voci richieste · {childItems.length}</h4>
                                                <ul className="divide-y divide-[color:color-mix(in_srgb,var(--lume-ink)_8%,transparent)]">
                                                    {childItems.map((child, index) => {
                                                        return (
                                                            <li
                                                                key={child.id}
                                                                className="flex flex-col gap-1 py-1.5 text-sm md:flex-row md:flex-wrap md:items-center md:justify-between md:gap-3"
                                                            >
                                                                <div className="min-w-0 flex-1 md:basis-40">
                                                                    <span className="font-medium text-[color:var(--lume-ink)]"><PrivacyBlur>{child.serviceName}</PrivacyBlur></span>
                                                                    {child.serviceCode && (
                                                                        <span className="lume-code ml-2 text-[color:var(--lume-ink-muted)]">
                                                                            <PrivacyBlur>{child.serviceCode}{child.codeSystem ? ` · ${child.codeSystem}` : ''}</PrivacyBlur>
                                                                        </span>
                                                                    )}
                                                                    <small>{optionLabel(STATUS_OPTIONS, child.status)} {formatDate(child.reportReceivedAt)}</small>
                                                                </div>
                                                                <ReportAction clearIssue={clearIssue} prescribedAt={item.prescribedAt} item={child} position={index + 1} />
                                                                <Badge tone={catalogMatchStatusSignal(child.matchStatus)} size="xs" className="shrink-0">{MATCH_LABELS[child.matchStatus] ?? 'da codificare'}</Badge>
                                                            </li>
                                                        );
                                                    })}
                                                </ul>
                                            </div>
                                        )}
                                        <DocumentReferenceChip references={refs} />
                                        {item.notes && (
                                            <p className="mt-3 text-sm leading-6 text-[color:var(--lume-ink-muted)]"><PrivacyBlur>{item.notes}</PrivacyBlur></p>
                                        )}

                                </Disclosure> : null}
                            </td>
                            <td className={`${styles.secondaryColumn} lume-registro`}><span className={styles.prescriptionDateLabel}>Prescritta il </span>{formatDate(item.prescribedAt) ?? '–'}</td>
                            <td><Badge tone={serviceStatusSignal(item.status)} size="xs" className={styles.status}>{optionLabel(STATUS_OPTIONS, item.status)}</Badge>
                                {priority !== 'unknown' && <div><Badge tone={PRIORITY_SIGNALS[priority] ?? 'neutral'} size="xs" className={styles.status}>{optionLabel(PRIORITY_OPTIONS, priority)}</Badge></div>}
                                {item.source === 'document_review' && <small>Da documento</small>}{item.source === 'legacy_therapy_cleanup' && <small>Da pulizia diario</small>}
                            </td>
                            <td>
                                <div className={styles.therapyActions}>
                                    {primary ? <Button {...tooltipProps('Aggiorna lo stato della prestazione al passo successivo')} variant="text" onClick={singleClick(() => markStep(item, primary))}>{primary.action}</Button> : null}
                                    <PatientSheetMenu label={menuLabel}
                                        trigger={props => <Button {...tooltipProps('Altre azioni sulla prestazione')} {...props} variant="icon" aria-label={menuLabel}><MoreHorizontal size={16} aria-hidden /></Button>}>
                                        {others.map(step => <button key={step.status} {...tooltipProps(step.tip)} type="button" role="menuitem"
                                            onClick={singleClick(() => markStep(item, step))}>{step.action}</button>)}
                                        {canCancel ? <button {...tooltipProps('Segna la prestazione come annullata; resta nello storico')} type="button" role="menuitem" onClick={singleClick(() => void updatePrescriptionAndItems(item, { status: 'cancelled' }))}>Annulla prestazione</button> : null}
                                        {isClosed ? <button {...tooltipProps('Sposta nel cestino una prestazione registrata per errore')} type="button" role="menuitem" disabled={prescriptionItems === undefined} onClick={() => void deleteItem(item)}>Elimina prestazione</button> : null}
                                    </PatientSheetMenu>
                                </div>

                            </td>
                        </tr>;
                    })}
                    </tbody></table>
                </div>
            )}
        </section>
    );
    return embedded ? <CollapsibleSection id="prestazioni" title="Prestazioni prescritte" count={count}
        defaultOpen={isFormOpen} headerAction={newButton} surfaceClassName={surfaceClassName} keepMounted>
        {content}
    </CollapsibleSection> : content;
}
