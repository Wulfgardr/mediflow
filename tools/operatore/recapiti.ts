import { createHash } from 'node:crypto';
import { z } from 'zod';
import { contesto, identita, trovaPersona } from './anagrafica';

const impronta = z.string().regex(/^[a-f0-9]{64}$/u);
const testo = z.string().trim().min(1).max(250).regex(/^[^|\p{C}]+$/u);
const schema = identita.safeExtend({
    sha256: impronta, conferma: impronta.optional(),
    telefono: z.string().regex(/^\+?\d{5,15}$/u), indirizzo: testo, caregiver: testo,
});
type Richiesta = z.output<typeof schema>;

export function leggiRecapiti(input: unknown, conCredenziali: boolean) {
    const risultato = conCredenziali ? z.strictObject({ segreto: z.string().min(1).max(256), paziente: schema }).safeParse(input)
        : schema.transform(paziente => ({ paziente, segreto: undefined })).safeParse(input);
    if (!risultato.success) throw new Error('Controlla identità, recapiti, fonte e conferma.');
    return risultato.data;
}

async function fonte(p: Richiesta, id: string, signal: AbortSignal) {
    const { createDossierPorts } = await import('@/lib/document-dossier-ports');
    const { loadPatientDossier } = await import('@/lib/document-dossier-session');
    const { latestAppliedOutcome, dossierFactFingerprint, dossierFactRef } = await import('@/lib/domain/documents/dossier-import');
    const ports = createDossierPorts();
    const vista = await loadPatientDossier(ports, id, signal);
    const documenti = vista?.documents.filter(d => d.record.source.sha256 === p.sha256);
    const doc = documenti?.[0];
    if (!vista || !doc || documenti?.length !== 1 || doc.attachment.patientId !== id || !doc.attachment.currentness
        || !doc.textVerified || !doc.text || !doc.preservationCurrent || doc.coverage.gaps.includes('identity_conflict')) return null;
    const codici = doc.record.identity.taxCodes.filter(c => c.role === 'patient_cf');
    if (!codici.length || codici.some(c => !c.checksumValid || c.value !== p.cf)) return null;
    const frase = `Telefono personale: ${p.telefono} | Residenza: ${p.indirizzo} | Caregiver: ${p.caregiver}`;
    const fatti = doc.record.facts.filter(f => f.kind === 'care_context' && f.decision === 'accepted'
        && f.values.text?.startsWith('Telefono personale:'));
    const fatto = fatti[0];
    if (!fatto?.evidence || fatto.negated || fatto.values.subject === 'familiare' || fatto.values.text !== frase
        || fatti.length !== 1 || doc.record.pendingWrites?.length
        || doc.text.slice(fatto.evidence.start, fatto.evidence.end).replace(/\s+/gu, ' ').trim() !== frase) return null;
    const voce = latestAppliedOutcome(doc.record, fatto.factId);
    if (voce?.outcome !== 'applied' || voce.target !== 'entries' || voce.factFingerprint !== dossierFactFingerprint(fatto)
        || !vista.current.entries.some(e => e.id === voce.recordId && e.dossierFactRef === dossierFactRef(doc.attachment.id, fatto.factId))) return null;
    const bytes = await ports.readAttachmentBytes(doc.attachment.id, id, signal);
    if (!bytes || await ports.sha256(bytes) !== p.sha256) return null;
    return JSON.stringify([doc.attachment.id, doc.attachment.currentness, p.sha256, voce.recordId, voce.factFingerprint]);
}

export async function recapiti(p: Richiesta, fissaSede: (id: string) => void) {
    const { db, ApiConflictError } = await import('@/lib/db');
    const signal = db.getSessionReadSignal();
    const sede = (await contesto(signal)).ambulatoryId;
    fissaSede(sede);
    const leggi = async () => trovaPersona(await db.patients.toArray({ signal, rejectAuthUnavailable: true }), p);
    const r = await leggi();
    const blocco = { esito: 'da verificare' };
    if (!r || !r.version || r.birthDatePrecision !== 'exact') return blocco;
    const valori = { phone: p.telefono, address: p.indirizzo, caregiver: p.caregiver };
    const patch: Partial<typeof valori> = {};
    const campi = [];
    for (const [chiave, nome] of [['phone', 'telefono'], ['address', 'indirizzo'], ['caregiver', 'caregiver']] as const) {
        if (r[chiave] === valori[chiave]) continue;
        if (r[chiave]) return blocco;
        patch[chiave] = valori[chiave];
        campi.push(nome);
    }
    const prova = await fonte(p, r.id, signal);
    if (!prova || (await contesto(signal)).ambulatoryId !== sede) return blocco;
    if (!campi.length) return { esito: 'invariato' };
    const conferma = createHash('sha256').update(JSON.stringify([sede, r.id, r.version, prova, patch])).digest('hex');
    if (!p.conferma) return { esito: 'anteprima', campi, conferma };
    if (p.conferma !== conferma) return blocco;
    signal.throwIfAborted();
    const incerto = { esito: 'incerto' };
    try {
        await db.patients.update(r.id, { ...patch, version: r.version, updatedAt: new Date() }, { signal });
        const dopo = await leggi();
        if (!dopo || dopo.id !== r.id || dopo.version !== r.version + 1 || dopo.phone !== p.telefono
            || dopo.address !== p.indirizzo || dopo.caregiver !== p.caregiver || await fonte(p, r.id, signal) !== prova
            || (await contesto(signal)).ambulatoryId !== sede) return incerto;
        return { esito: 'verificato', compilati: campi.length };
    } catch (errore) { return errore instanceof ApiConflictError ? blocco : incerto; }
}
