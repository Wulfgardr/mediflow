import { dossierReviewCoverage, dossierFactVisible, handledDossierSections } from '@/components/dossier-acquisition-coverage';
import { loadDossierAcquisition, loadPatientDossier, readDossierAcquisitionSource, type DossierPorts } from '@/lib/document-dossier-session';
import { latestAppliedOutcome } from '@/lib/domain/documents/dossier-import';

export function nonVerificato(sha256: string, motivo: string, presente: boolean | null = null) {
    const esiti: Record<string, number> = {};
    return { sha256, presente, originale_verificato: false, revisione_completa: false,
        motivi: [motivo], esiti, revisione_fonte: null, fattiScritti: 0 };
}

export async function documenti(ports: DossierPorts, patientId: string, impronte: string[], signal: AbortSignal) {
    const vista = await loadPatientDossier(ports, patientId, signal);
    if (!vista) throw new Error('Scheda non disponibile.');
    const risultati = [];
    for (const sha256 of impronte) {
        const corrispondenze = vista.documents.filter(d => d.record.source.sha256 === sha256);
        const [doc] = corrispondenze;
        if (!doc) {
            risultati.push(vista.invalidDocuments ? nonVerificato(sha256, 'invalid_document') : nonVerificato(sha256, 'absent', false));
            continue;
        }
        if (corrispondenze.length > 1) {
            risultati.push(nonVerificato(sha256, 'duplicate', true));
            continue;
        }
        const { attachment, record } = doc;
        const attachmentId = attachment.id;
        const target = { patientId, attachmentId, signal };
        const bytes = await readDossierAcquisitionSource(ports, { ...target, sourceSha256: sha256 });
        const verificato = doc.preservationCurrent && !!bytes;
        bytes?.fill(0);
        const ricevuta = await loadDossierAcquisition(ports, target);
        const registro = ricevuta?.sourceSha256 === sha256 ? ricevuta : null;
        const copertura = dossierReviewCoverage(doc, registro, !registro);
        const motivi = new Set<string>(copertura.gaps);
        const esiti: Record<string, number> = { acquired: 0, applied: 0, pending: 0 };
        function conta(codice: string) { esiti[codice] = (esiti[codice] ?? 0) + 1; }
        if (!registro) motivi.add('journal_unavailable');
        if (!verificato) motivi.add('source_changed');
        if (record.pendingWrites?.length) motivi.add('apply_uncertain');
        for (const voce of registro?.items ?? []) {
            conta(voce.status);
            motivi.add(voce.reason);
        }
        const sezioni = handledDossierSections(record, registro);
        for (const fatto of record.facts) {
            if (!dossierFactVisible(fatto, sezioni)) continue;
            conta(fatto.decision === 'accepted' ? latestAppliedOutcome(record, fatto.factId)?.outcome ?? 'accepted' : fatto.decision);
        }
        risultati.push({ sha256, presente: true, originale_verificato: verificato,
            revisione_completa: verificato && copertura.complete && !record.pendingWrites?.length,
            revisione_fonte: attachment.currentness?.revision ?? null, esiti, motivi: [...motivi].sort(), fattiScritti: 0 });
    }
    signal.throwIfAborted();
    return risultati;
}

export type Documento = Awaited<ReturnType<typeof documenti>>[number];
