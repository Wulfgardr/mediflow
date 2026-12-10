'use client';

import { Disclosure } from '@/components/disclosure';
import { FunctionModelPicker, useFunctionModelPicker } from '@/components/function-models/function-model-picker';
import { usePluginLocalUiWork } from './use-plugin-local-ui-work';
import { useVisitContext, VisitContextSwitch, type VisitContext } from './patient-summary-rows';
import { useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { AlertTriangle, RefreshCw, ShieldCheck, Sparkles } from 'lucide-react';
import { ClinicalMarkdown } from '@/components/clinical-markdown';

import PrivacyBlur from '@/components/privacy-blur';
import { InkState } from '@/components/ui/ink-state';
import styles from './patient-insight.module.css';
import disclosure from '@/components/patient-disclosure.module.css';
import {
    AI_PATIENT_INSIGHT_KILL_SWITCH_KEY,
    isAiPatientInsightEnabledValue,
} from '@/lib/ai-patient-insight-kill-switch';
import {
    PATIENT_INSIGHT_REVIEW_NOTICE,
    buildPatientInsightPreviewRequest,
    parsePatientInsightPreviewWireRoot,
    patientInsightFailureMessage,
    type PatientInsightPreviewWire,
} from '@/lib/ai-providers/fabric/patient-insight-preview-contract';
import { db, type Patient } from '@/lib/db';
import { useLiveQuery } from '@/lib/live-query';
import { currentPatientInsightSourceSignature, patientInsightSourceSignature } from '@/lib/patient-insight-source-signature';

interface AIPatientInsightProps {
    patient: Patient;
    stale?: boolean;
    onProposalChange?: (patientKey: string | null, preview: PatientInsightCardPreview | null) => void;
}

export type PatientInsightCardPreview = Extract<PatientInsightPreviewWire, { status: 'available' }>;
type StoredPreview = Readonly<{ patientId: string; patientKey: string; sourceSignature: string; value: PatientInsightCardPreview }>;

/* the same minimal read a generation sends, so a later read can be compared with it. */
function readInsightSources(patientId: string) {
    return Promise.all([
        db.entries.query({ patientId, orderBy: 'date', orderDir: 'desc', limit: 12 }).toArray(),
        db.therapies.query({ patientId, limit: 12 }).toArray(),
    ]);
}

/* scoped control geometry overrides the legacy shared button chrome. */
const actionStyle = { borderRadius: 'var(--lume-control-radius, 10px)', fontSize: '0.875rem', minHeight: 'var(--lume-control-height, 44px)' };
const VENUE_LABELS = { local_process: 'Processo locale', cloud: 'Servizio esterno' } as const;
const EGRESS_LABELS = { none: 'Nessuna uscita dati', redacted_explicit_consent: 'Contenuti oscurati inviati con consenso' } as const;
const PREPROCESSING_LABELS = {
    context_minimization: 'Riduzione del contesto', layer1_redaction: 'Primo passaggio di oscuramento',
    layer2_redaction: 'Secondo passaggio di oscuramento', envelope_validation: 'Verifica del formato',
} as const;
const INSIGHT_SECTIONS = { alerts: 'Attenzioni', currentState: 'Stato attuale', nextSteps: 'Prossimi passi', gaps: 'Dati mancanti' } as const;
const INSIGHT_ORDER: Record<VisitContext, readonly (keyof typeof INSIGHT_SECTIONS)[]> = {
    territorio: ['currentState', 'alerts', 'nextSteps', 'gaps'], urgenza: ['alerts', 'currentState', 'nextSteps', 'gaps'],
};

function InsightList({ title, items, warning }: Readonly<{ title: string; items: readonly string[]; warning: boolean }>) {
    return items.length === 0 ? null : <section className={warning ? styles.alerts : styles.part}><h4>{title}</h4><ul>{items.map((item, index) => <li key={`${index}-${item}`}>
        {warning ? <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[color:var(--lume-signal-warning)]" aria-hidden="true" /> : null}<PrivacyBlur intensity="sm">{item}</PrivacyBlur>
    </li>)}</ul></section>;
}

export default function AIPatientInsight({ patient, stale = false, onProposalChange }: AIPatientInsightProps) {
    const { begin: beginPluginWork, finish: finishPluginWork } = usePluginLocalUiWork('patient_insight', patient.id);
    const patientKey = `${patient.id}:${patient.version ?? 'unknown'}`;
    const picker = useFunctionModelPicker('patient_insight', patientKey, stale);
    const visitContext = useVisitContext();
    const [storedPreview, setPreview] = useState<StoredPreview | null>(null);
    const [storedError, setStoredError] = useState<Readonly<{ patientKey: string; value: string | null }> | null>(null);
    const [generation, setGeneration] = useState<Readonly<{ patientKey: string; active: boolean }>>({ patientKey, active: false });
    const [progress, setProgress] = useState('');
    const abortControllerRef = useRef<AbortController | null>(null);
    const killSwitch = useLiveQuery(
        () => db.settings.get(AI_PATIENT_INSIGHT_KILL_SWITCH_KEY),
        [], undefined, ['settings'],
    );
    const enabled = isAiPatientInsightEnabledValue(killSwitch?.value);
    const shown = picker.active && storedPreview?.patientId === patient.id ? storedPreview : null;
    /* a proposal is current only while a request made now would send the same sources. */
    const liveSignature = useLiveQuery(async () => {
        if (!shown) return null;
        const [entries, therapies] = await readInsightSources(patient.id);
        return { patientKey, signature: currentPatientInsightSourceSignature({ patient, entries, therapies }) };
    }, [patient.id, patientKey, shown !== null], null, ['entries', 'therapies']);
    const superseded = shown !== null && (shown.patientKey !== patientKey
        || (liveSignature?.patientKey === patientKey && liveSignature.signature !== shown.sourceSignature));
    const preview = shown && !superseded ? shown.value : null;
    const error = storedError?.patientKey === patientKey ? storedError.value : null;
    const isGenerating = generation.patientKey === patientKey && generation.active;
    const setError = (value: string | null) => setStoredError({ patientKey, value });

    useEffect(() => {
        onProposalChange?.(preview ? patientKey : null, preview);
        return () => onProposalChange?.(null, null);
    }, [onProposalChange, patientKey, preview]);

    useEffect(() => {
        abortControllerRef.current?.abort(); setGeneration({ patientKey, active: false });
        /* a newer revision of the same patient keeps the proposal, declared superseded; anything else clears it. */
        setPreview(previous => previous && previous.patientId === patient.id && previous.patientKey !== patientKey ? previous : null);
        return () => { finishPluginWork(); abortControllerRef.current?.abort(); };
    }, [patient.id, patientKey, picker.active, picker.view.choice, picker.view.blocked, picker.view.preparationRevision, finishPluginWork]);

    const generateInsight = async () => {
        if (!enabled) {
            setError('Quadro paziente è disabilitato. Si riattiva in Impostazioni IA.');
            return;
        }
        beginPluginWork(stopGeneration);
        const controller = new AbortController(); abortControllerRef.current = controller;
        setGeneration({ patientKey, active: true }); setPreview(null); setError(null); setProgress('Raccolta del contesto clinico minimo…');
        try {
            const modelToken = await picker.client.begin();
            const [entries, therapies] = await readInsightSources(patient.id);
            if (controller.signal.aborted) return;
            const request = buildPatientInsightPreviewRequest({
                patient, entries, therapies,
                requestId: `pi_${crypto.randomUUID()}`,
                capturedAt: new Date().toISOString(),
            });
            setProgress('Verifica della richiesta…');
            const response = await picker.client.fetch('/api/ai/patient-insight/preview', {
                method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: controller.signal,
                headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(request),
            });
            if (controller.signal.aborted) return;
            if (!response.ok) {
                setError(response.status === 401 ? 'La sessione non è più disponibile. Accedi di nuovo.' : 'Quadro paziente non è disponibile in questo momento.');
                return;
            }
            setProgress('Controllo della proposta clinica…');
            const root = parsePatientInsightPreviewWireRoot(await response.json());
            if (controller.signal.aborted || !picker.client.isCurrent(modelToken)) return;
            if (!root) { setError('La risposta non ha superato i controlli locali.'); return; }
            const result = root.preview;
            if (result.status !== 'available') { setError(patientInsightFailureMessage(result)); return; }
            if (result.writesPerformed !== 0 || result.apply !== 'denied' || result.proposal.reviewOnly !== true) {
                setError('La risposta non ha superato i controlli locali.'); return;
            }
            setPreview({ patientId: patient.id, patientKey, sourceSignature: patientInsightSourceSignature(request), value: result });
        } catch {
            if (!controller.signal.aborted) setError('Quadro paziente non è disponibile in questo momento.');
        } finally {
            if (abortControllerRef.current === controller) {
                finishPluginWork(); abortControllerRef.current = null; setGeneration({ patientKey, active: false }); setProgress('');
            }
        }
    };

    const stopGeneration = () => {
        finishPluginWork();
        picker.client.reset(picker.active);
        abortControllerRef.current?.abort(); abortControllerRef.current = null;
        setGeneration({ patientKey, active: false }); setProgress(''); setError('Generazione interrotta. Nessuna modifica è stata applicata.');
    };

    if (!patient.aiSummary && !shown && !isGenerating) {
        return enabled ? (
            <section className="min-w-0 space-y-4 py-3 text-sm leading-relaxed text-[color:var(--lume-ink)]">
                <button type="button" onClick={generateInsight} disabled={!picker.canGenerate} className="ui-btn-primary" style={actionStyle}><Sparkles className="h-4 w-4" aria-hidden="true" />Genera proposta</button>
                {error && <p role="alert" className="text-[color:var(--lume-signal-critical)]">{error}</p>}
                <FunctionModelPicker picker={picker} />
            </section>
        ) : (
            <section className="min-w-0 space-y-4 py-3 text-sm leading-relaxed text-[color:var(--lume-ink)]" data-testid="patient-insight-disabled-card">
                <h3 className="text-base font-semibold">Quadro paziente disabilitato</h3>
                <Link href="/settings/ai/funzioni" className="ui-btn-secondary" style={actionStyle}>Apri Impostazioni IA</Link>
            </section>
        );
    }

    return (
        /* one reading plane, visible clinical content and collapsed technical evidence. */
        <section className="min-w-0 space-y-5 py-3 text-sm leading-relaxed text-[color:var(--lume-ink)] [overflow-wrap:anywhere]">
            <header className="flex flex-wrap items-start justify-between gap-3">
                <p className="min-w-0 flex-1 basis-64 text-[color:var(--lume-ink-muted)]">{picker.view.remote ? 'OpenAI · dati oscurati' : 'Modello sul Mac'}</p>
                <button type="button" onClick={generateInsight} disabled={isGenerating || !enabled || !picker.canGenerate} className="ui-btn-secondary" style={actionStyle}><RefreshCw className="h-4 w-4" aria-hidden="true" />{isGenerating ? 'Analisi…' : 'Nuova proposta'}</button>
            </header>
            <FunctionModelPicker picker={picker} />
            {error && <p role="alert" className="flex items-start gap-2 text-[color:var(--lume-signal-critical)]"><AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />{error}</p>}
            {!enabled && <p data-testid="patient-insight-disabled-banner" className="text-[color:var(--lume-ink-muted)]">La funzione è disabilitata per le nuove generazioni.</p>}
            {isGenerating && (
                <div className="flex flex-wrap items-center justify-between gap-3 py-4" role="status">
                    <div><p className="font-semibold">Analisi in corso</p><p className="mt-1 text-[color:var(--lume-ink-muted)]">{progress}</p></div>
                    <button type="button" onClick={stopGeneration} className="ui-btn-secondary" style={actionStyle}>Interrompi</button>
                </div>
            )}

            {!isGenerating && superseded && (
                <section className="space-y-2" data-testid="patient-insight-superseded" role="status">
                    <h4 className="font-semibold">Proposta superata</h4>
                    <p className="text-[color:var(--lume-ink-muted)]">Profilo, diario o terapie sono cambiati dopo la generazione.</p>
                </section>
            )}

            {!isGenerating && preview && (
                <section className={`${styles.proposal} min-w-0 space-y-5`} data-testid="patient-insight-review-proposal" data-context={visitContext}>
                    <div className={styles.proposalHead}>
                        <h4 className="text-base font-semibold"><InkState state="pencil">Proposta · da rivedere</InkState></h4>
                        <VisitContextSwitch value={visitContext} />
                        <p className="mt-2"><span className="text-[color:var(--lume-ink-muted)]">Modello usato: </span>{preview.receipt.model} · {preview.receipt.provider}</p>
                    </div>
                    {/* the model can misstate what is done or still to do: the doctor reads each sentence against its source. */}
                    <p className="font-semibold" data-testid="patient-insight-review-notice">{PATIENT_INSIGHT_REVIEW_NOTICE}</p>
                    <InsightList title="Sintesi" items={preview.proposal.summary ? [preview.proposal.summary] : []} warning={false} />
                    {INSIGHT_ORDER[visitContext].map(key => <InsightList key={key} title={INSIGHT_SECTIONS[key]} items={preview.proposal[key]} warning={key === 'alerts'} />)}
                    <div>
                        <h4 className="font-semibold">Fonti della proposta</h4>
                        <nav aria-label="Dati in cartella per la revisione" className="mt-2 flex flex-wrap gap-2">{([['quadro', 'Quadro clinico'], ['terapie', 'Terapie'], ['diario', 'Diario']] as const).map(([anchor, label]) =>
                            <Link key={anchor} href={`/patients/${patient.id}/modules#${anchor}`} className="ui-btn-secondary" style={actionStyle}>{label}</Link>)}</nav>
                    </div>
                    <Disclosure className={disclosure.disclosure} title="Dettagli di verifica">
                        <div className="space-y-3 pb-4 text-sm text-[color:var(--lume-ink-muted)]">
                            <p className="flex items-center gap-2 font-semibold"><ShieldCheck className="h-4 w-4" aria-hidden="true" />Ricevuta, provenienza e validità</p>
                            <dl className="grid min-w-0 gap-3 sm:grid-cols-2">
                                <div><dt>Esecuzione</dt><dd className="text-[color:var(--lume-ink)]">{preview.receipt.provider} · {preview.receipt.model} · {VENUE_LABELS[preview.receipt.venue]} · {EGRESS_LABELS[preview.receipt.egress]}</dd></div>
                                <div><dt>Provenienza</dt><dd className="text-[color:var(--lume-ink)]">{preview.provenance.preprocessing.map(step => PREPROCESSING_LABELS[step]).join(' → ')}</dd></div>
                                <div><dt>Validità</dt><dd className="text-[color:var(--lume-ink)]">Selezione {preview.proposal.currentness.selectionEpoch} · revisione {preview.proposal.currentness.patientRevision}</dd></div>
                                <div><dt>Cattura / verifica</dt><dd className="text-[color:var(--lume-ink)]">{new Date(preview.proposal.currentness.capturedAt).toLocaleString('it-IT')} · {new Date(preview.proposal.currentness.verifiedAt).toLocaleString('it-IT')}</dd></div>
                            </dl>
                        </div>
                    </Disclosure>
                </section>
            )}

            {!isGenerating && !shown && patient.aiSummary && (
                <section className="space-y-3" data-testid="patient-insight-historical-summary">
                    <h4 className="font-semibold">Riepilogo storico salvato</h4>
                    {stale && <p className="text-[color:var(--lume-ink-muted)]">Dati modificati dopo la generazione</p>}
                    <div className="prose prose-sm max-w-none text-[color:var(--lume-ink)] prose-headings:text-[color:var(--lume-ink)] prose-strong:text-[color:var(--lume-ink)]"><PrivacyBlur intensity="sm"><ClinicalMarkdown>{patient.aiSummary.replace(/Quadro attuale/g, 'Stato attuale')}</ClinicalMarkdown></PrivacyBlur></div>
                    <p className="text-[color:var(--lume-ink-muted)]">Le nuove generazioni non sostituiscono né aggiornano automaticamente questo contenuto.</p>
                </section>
            )}
        </section>
    );
}
