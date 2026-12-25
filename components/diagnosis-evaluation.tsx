import { useState } from 'react';
import { db } from '@/lib/db';
import { diagnosisHistory, prepareDiagnosisDecision } from '@/lib/diagnosis-decision';
import { sendVisitCommit } from '@/lib/visit-commit-client';
import { patientDocumentScope } from '@/lib/patient-document-create-client';
import { assessment } from '@/lib/visit-assessment';
import { WHO_EMBEDDED_BINDING } from '@/lib/reference-data/icd11-embedded-contract';
import ICDAutocomplete from './icd-autocomplete';
import PrivacyBlur from './privacy-blur';
import { useConfirm } from './ui/confirm-dialog';

async function load(patientId: string, index: number, version?: number) {
    const signal = db.getSessionReadSignal();
    const patient = await db.patients.get(patientId, { signal });
    const row = patient?.diagnoses?.at(index);
    if (!patient || !row || version !== patient.version) throw new Error();
    const entries = await db.entries.query({ patientId }).toArray({ rejectAuthUnavailable: true });
    return { patient, row, entries, signal, ...diagnosisHistory(patientId, row.id ?? '', entries) };
}

export function DiagnosisEvaluation({ patientId, index, version, done, busy }: { busy: (value: boolean) => void; patientId: string; index: number; version: number | undefined; done: () => void }) {
    const confirm = useConfirm();
    const [snapshot, show] = useState<Awaited<ReturnType<typeof load>>>();
    const [choice, select] = useState({ code: '', description: '', system: 'ICD-11', canonicalUri: '', datasetSnapshotId: '' });
    const [mode, setMode] = useState('');
    const [text, write] = useState('');
    const [error, fail] = useState<'session' | 'decision'>();
    async function commit(revoke: boolean) {
        if (!snapshot || !(await confirm({ title: revoke ? 'Revocare la codifica?' : 'Adottare la codifica ICD-11?',
            message: revoke ? 'La valutazione resterà nel diario.' : <PrivacyBlur>{choice.code} · {choice.description}</PrivacyBlur>, confirmLabel: revoke ? 'Revoca' : 'Adotta' })).confirmed) return;
        busy(true);
        try {
            const ambulatoryId = await patientDocumentScope(async () => (await db.ambulatories.toArray()).find(item => item.isDefault)?.id ?? null);
            const { code, description, canonicalUri, datasetSnapshotId } = choice;
            const command = await prepareDiagnosisDecision(snapshot.patient, snapshot.row, snapshot.entries, { ambulatoryId, confirmed: true,
                selection: revoke ? null : { code, description, canonicalUri, datasetSnapshotId }, mode: assessment.shape.mode.parse(mode), ...(text.trim() ? { interpretation: text } : {}) }, value => db.sealLocalDraft(value));
            snapshot.signal.throwIfAborted();
            if ((await sendVisitCommit(command)).outcome !== 'committed') throw new Error();
            done();
        } catch (error) { fail(error instanceof DOMException && error.name === 'AbortError' ? 'session' : 'decision'); busy(false); }
    }
    if (error === 'session') return <p role="alert">Sessione cambiata. Riapri la scheda.</p>;
    if (error) return <p role="alert">Valutazione non verificata. Rileggi la scheda prima di riprovare.</p>;
    if (!snapshot) return <button type="button" className="mf-button-text" onClick={() => void load(patientId, index, version).then(show).catch(() => fail('decision'))}>Valuta la diagnosi</button>;
    return <div className="grid gap-2">
        {snapshot.history.map(item => <p key={item.id}>{item.date.toLocaleDateString('it-IT')} · <PrivacyBlur>{item.recordedBy} · {item.original.description} · {item.original.system} {item.original.code} · {item.interpretation} · {item.adopted ? `${item.adopted.code} ${item.adopted.description} (${item.adopted.reference.releaseId})` : 'Revocata'}</PrivacyBlur></p>)}
        <label>Modalità<select className="mf-input" value={mode} onChange={e => setMode(e.target.value)}><option value="">Scegli</option>
            {assessment.shape.mode.options.map(value => <option key={value} value={value}>{value.replace('_', ' ')}</option>)}</select></label>
        <label>Interpretazione facoltativa<input className="mf-input" maxLength={2048} value={text} onChange={e => write(e.target.value)} /></label>
        <label htmlFor={'valutazione-' + index}>Codifica ICD-11 dal catalogo incorporato</label>
        <ICDAutocomplete inputId={'valutazione-' + index} value={choice} onChange={item => select({ ...item, canonicalUri: item.canonicalUri ?? '',
            datasetSnapshotId: item.reference?.bindingId === WHO_EMBEDDED_BINDING ? item.reference.datasetSnapshotId : '' })} />
        <button type="button" className="mf-button-secondary" disabled={!mode || !choice.datasetSnapshotId} onClick={() => void commit(false)}>Adotta ICD-11</button>
        {snapshot.active && <button type="button" className="mf-button-text" disabled={!mode} onClick={() => void commit(true)}>Revoca codifica</button>}
    </div>;
}
