'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { proposalData, proposalModel, proposalSteps } from '@/lib/ai-labels';

import { patientDisplayName } from '@/lib/patient-identity';
import { formatCountLabel } from '@/lib/format-count';
import { InkState } from '@/components/ui/ink-state';
import type { PatientSmartImportProjectionCaptureInput } from '@/lib/domain/documents/patient-smart-import-projection-capture';
import styles from './patient-smart-import.module.css';
import { usePluginLocalUiWork } from './use-plugin-local-ui-work';
import { Disclosure } from '@/components/disclosure';
import { useEffect, useEffectEvent, useRef, useState } from 'react';
import { ChoiceField } from '@/components/choice-field';
import { FunctionModelPicker, useFunctionModelPicker } from '@/components/function-models/function-model-picker';
import PrivacyBlur from '@/components/privacy-blur';
import { createSmartImportReviewBrowserController } from '@/lib/security/smart-import-review-browser-controller';
import type { SmartImportPreviewWireRoot } from '@/lib/smart-import-preview-wire';
import { SmartImportContextProposalBrowserAdapterError, type SmartImportContextProposal, type SmartImportAmbulatoryChoice } from '@/lib/security/smart-import-patient-context-browser-adapter';
import disclosure from '@/components/patient-disclosure.module.css';

export function PatientSmartImportFabricPreviewCard({ patientId, captureInput, enabled, onProposalChange }: {
    patientId: string;
    captureInput: PatientSmartImportProjectionCaptureInput;
    enabled: boolean;
    onProposalChange?: (capture: PatientSmartImportProjectionCaptureInput | null) => void;
}) {
    const { begin: beginPluginWork, finish: finishPluginWork } = usePluginLocalUiWork('smart_import', patientId);
    const picker = useFunctionModelPicker('smart_import', patientId, captureInput, enabled);
    const [controller] = useState(() => createSmartImportReviewBrowserController({ fetch: picker.client.fetch }));
    const generation = useRef(0); const handler = useRef(false);
    const [proposal, setProposal] = useState<SmartImportContextProposal | null>(null);
    const [ambulatory, setAmbulatory] = useState<SmartImportAmbulatoryChoice | null>(null); const [confirmed, setConfirmed] = useState(false);
    const [result, setResult] = useState<{ wire: SmartImportPreviewWireRoot; capture: PatientSmartImportProjectionCaptureInput } | null>(null); const [error, setError] = useState<string | null>(null); const [phase, setPhase] = useState<'idle' | 'loading' | 'confirm' | 'running' | 'terminal'>('idle');
    const reset = () => { finishPluginWork(); generation.current += 1; handler.current = false; controller.reset(); setProposal(null); setAmbulatory(null); setConfirmed(false); setResult(null); setError(null); setPhase('idle'); };
    const resetFromContext = useEffectEvent(reset);
    const resetFromChoice = useEffectEvent(() => { if (phase === 'running') reset(); else { setResult(null); setConfirmed(false); } });
    useEffect(() => () => { finishPluginWork(); generation.current += 1; controller.reset(); }, [controller, finishPluginWork]);
    useEffect(() => { resetFromContext(); }, [controller, patientId, captureInput, picker.active, picker.view.blocked, picker.view.preparationRevision]);
    useEffect(() => { resetFromChoice(); }, [picker.view.choice]);
    const cancel = () => { picker.client.reset(picker.active); reset(); };
    const load = async () => {
        if (phase !== 'idle' || handler.current || !enabled) return;
        beginPluginWork(cancel);
        handler.current = true; const token = ++generation.current; setPhase('loading'); setError(null);
        try { const value = await controller.readProposal(patientId); if (token !== generation.current) return; setProposal(value); setAmbulatory(null); setPhase('confirm'); }
        catch (loadError) { if (token !== generation.current) return; finishPluginWork(); setError(loadError instanceof SmartImportContextProposalBrowserAdapterError && loadError.code === 'context_missing'
            ? 'Aggiungi un ambulatorio nelle impostazioni, poi riprova.' : 'Impossibile leggere paziente e ambulatori. Controlla la sessione e riprova.'); setPhase('terminal'); }
        finally { if (token === generation.current) handler.current = false; }
    };
    const run = async () => {
        if (phase !== 'confirm' || !proposal || !ambulatory || !confirmed || handler.current || !enabled) return; handler.current = true; const token = ++generation.current; const currentProposal = proposal; setPhase('running'); setError(null);
        try { const modelToken = await picker.client.begin(); const value = await controller.run({ patientId, proposal: currentProposal, ambulatory, captureInput }, true); if (token !== generation.current || !picker.client.isCurrent(modelToken)) return; setResult({ wire: value, capture: captureInput }); setProposal(null); setAmbulatory(null); setConfirmed(false); setPhase('terminal'); }
        catch { if (token !== generation.current) return; setProposal(null); setConfirmed(false); setError('Anteprima non disponibile. Scegli Ricomincia per ripartire.'); setPhase('terminal'); }
        finally { if (token === generation.current) { finishPluginWork(); handler.current = false; } }
    };
    const preview = picker.active && result?.capture === captureInput ? result.wire.preview : undefined;
    useEffect(() => {
        onProposalChange?.(preview?.status === 'available' ? captureInput : null);
        return () => onProposalChange?.(null);
    }, [captureInput, onProposalChange, preview?.status]);
    return (
        <section className={`${disclosure.synthesis} space-y-4`} aria-label="Importazione assistita" data-testid="fabric-preview-card">
            <p>Raccogli dalle fonti della cartella una proposta di diagnosi, terapie e prestazioni da rivedere.</p>
            <FunctionModelPicker picker={picker} />
            {phase === 'idle' && <button {...tooltipProps("Controlla i dati da usare")} type="button" className="ui-btn-secondary" disabled={!enabled || !picker.active} onClick={load}>Prepara proposta</button>}
            {phase === 'loading' && <p className="mt-2">Caricamento contesto…</p>}
            {phase === 'confirm' && proposal && (
                <div className="mt-2 space-y-2">
                    <p><PrivacyBlur>Paziente: {patientDisplayName(proposal, 'given-first')}</PrivacyBlur></p>
                    <ChoiceField {...tooltipProps("Scegli la sede di destinazione")} label="Ambulatorio per questa proposta" value={ambulatory?.ambulatoryId ?? ''}
                            onChange={event => { setAmbulatory(proposal.ambulatories.find(row => row.ambulatoryId === event.target.value) ?? null); setConfirmed(false); }}>
                            <option value="">Scegli l’ambulatorio</option>
                            {proposal.ambulatories.map(row => <option key={row.ambulatoryId} value={row.ambulatoryId}>{row.name}{row.address ? ` · ${row.address}` : ''}</option>)}
                        </ChoiceField>
                    <label className="flex min-h-11 items-start gap-3 py-2">
                        <input {...tooltipProps("Conferma la verifica dei dati")} className="mt-1 h-4 w-4" type="checkbox" disabled={!ambulatory} checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                        Confermo paziente e ambulatorio per una proposta da rivedere. La cartella resta invariata.
                    </label>
                    <div className="flex flex-wrap gap-3"><button {...tooltipProps("Prepara i dati da rivedere")} type="button" className="ui-btn-primary" disabled={!enabled || !ambulatory || !confirmed || !picker.canGenerate} onClick={run}>Conferma e genera proposta</button>
                    <button {...tooltipProps("Abbandona l’anteprima")} type="button" className="ui-btn-secondary" onClick={reset}>Annulla</button></div>
                </div>
            )}
            {phase === 'running' && <div className="mt-2 flex items-center gap-3">
                <p role="status">Generazione anteprima…</p>
                <button {...tooltipProps("Interrompi la preparazione")} type="button" className="mf-button-secondary" onClick={cancel}>Annulla</button>
            </div>}
            {phase === 'terminal' && (
                <>
                    <div className="mt-3 space-y-3">
                        {preview?.status === 'available' && (
                            <>
                                <div className={styles.proposal} data-testid="smart-import-review-proposal">
                                    <h4><InkState state="pencil">Proposta · da rivedere</InkState></h4>
                                    <p>La proposta non è stata inserita in scheda.</p>
                                    <PrivacyBlur intensity="sm">{preview.proposal.summary}</PrivacyBlur>
                                    <p>{preview.proposal.diagnoses.length} diagnosi · {formatCountLabel(preview.proposal.therapies.length, 'terapia', 'terapie')} · {formatCountLabel(preview.proposal.servicePrescriptions.length, 'prestazione', 'prestazioni')}</p>
                                </div>
                                <div>
                                    <h4>Fonti raccolte per la proposta</h4>
                                    <ul className={styles.sources}>
                                        {result!.capture.sources.map(source => <li key={source.originKey}>
                                            <a {...tooltipProps("Consulta la fonte")} href={source.kind === 'patient-notes' ? '#quadro' : source.kind === 'clinical-entry' ? '#diario' : '#documenti'}>{source.label}</a>
                                        </li>)}
                                    </ul>
                                    <p>Confronta la proposta con le fonti prima di registrare dati nella cartella.</p>
                                </div>
                                <p className="break-words">{proposalModel(preview.receipt)}</p>
                                <Disclosure className={disclosure.disclosure} title="Dettagli di verifica">
                                <dl className="grid gap-x-3 gap-y-1 text-sm sm:grid-cols-[auto_1fr]" data-testid="smart-import-fabric-disclosure">
                                    <dt>Invio dei dati</dt>
                                    <dd>{proposalData(preview.receipt.provider)}</dd>
                                    <dt>Provenienza</dt>
                                    <dd>{proposalSteps(preview.provenance.preprocessing)}</dd>
                                    <dt>Riferimento della revisione</dt>
                                    <dd className="break-all type-code">{preview.reviewRef}</dd>
                                </dl>
                                </Disclosure>
                            </>
                        )}
                        {preview && preview.status !== 'available' && <p>{preview.status === 'failed' && preview.code === 'response_truncated'
                            ? 'La risposta del modello si è interrotta prima della fine. Riprova.'
                            : 'Anteprima non disponibile come proposta utilizzabile.'}</p>}
                        {error && <p>{error}</p>}
                    </div>
                    <button {...tooltipProps("Riparti dalla selezione")} className="ui-btn-secondary mt-2" type="button" onClick={() => { picker.client.reset(picker.active); reset(); }}>Ricomincia</button>
                </>
            )}
        </section>
    );
}
