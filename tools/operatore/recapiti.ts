import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';
import type { Patient, Therapy } from '@/lib/db';
import { documentiRichiesti, contesto, identita, trovaPersona, impronta, leggiRichiesta } from './anagrafica';

const testo = z.string().trim().min(1).max(250).regex(/^[^|\p{C}]+$/u);
const fonte = identita.safeExtend({ sha256: impronta, conferma: impronta.optional() });
const contatti = fonte.safeExtend({ telefono: z.string().regex(/^\+?\d{5,15}$/u), indirizzo: testo, caregiver: testo });
const codici = fonte.safeExtend({ diagnosi: z.array(z.strictObject({
    descrizione: testo, codice: z.string().regex(/^[A-Z0-9][A-Z0-9.-]{1,31}$/u), titolo: z.string().min(1).max(4096),
})).min(1).max(40) });
const farmaco = fonte.safeExtend({ terapia: z.strictObject({
    farmaco: testo.regex(/^[\p{L}\p{N} '/+.-]+$/u), posologia: testo.regex(/^(?:[^.]|\.(?=\d))+$/u), fonte: testo,
    principio: testo.regex(/^[\p{L}\p{N} '+/-]+$/u), atc: z.string().regex(/^[A-Z]\d{2}[A-Z]{2}\d{2}$/u),
}) });
const clinica = z.union([codici, farmaco, identita.safeExtend({ sha256: impronta, riepilogo: z.literal(true), conferma: z.never().optional() })]);
type Richiesta = z.output<typeof contatti | typeof clinica>;
const hash = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

export function leggiConfronto(input: unknown, conCredenziali: boolean, comando: string) {
    return leggiRichiesta(comando === 'recapiti' ? contatti : clinica, input, conCredenziali);
}

export function riscontroTesto(frase: string, { indirizzo, telefono, caregiver }: Pick<z.output<typeof contatti>, 'indirizzo' | 'telefono' | 'caregiver'>) {
    const valori = [indirizzo, telefono, caregiver];
    if (!valori.every(v => frase.split(v).length === 2) || frase.includes('§')) return false;
    const traccia = valori.reduce((s, v, i) => s.replace(v, '§' + i), frase);
    const [casa = '', numero = '', referente = '', ...resto] = traccia.split(/[.;]\s+/u);
    return /^(?:(?:Indirizzo|Residenza):? )?§0(?:, [^.;]*)?$/iu.test(casa)
        && /^Telefono(?: personale| in [\p{L} ]{1,60})?:? §1(?:, da (?:ri)?confermare|, da verificare)?$/iu.test(numero)
        && /^Caregiver:? §2\.?$/iu.test(referente)
        && !/\b(?:non|errat[oa]|revocat[oa]|vecchi[oa]|precedente|escludere|familiare|figli[oa]|coniuge|sostituito)\b|\d{5}/iu.test(traccia)
        && !/\b(?:telefono|cellulare|caregiver|residenza|indirizzo)\b/iu.test([casa.replace(/^(?:Indirizzo|Residenza)/iu, ''), numero.slice(8), ...resto].join(' '));
}

async function piano(p: Richiesta, r: Patient, signal: AbortSignal) {
    const { createDossierPorts } = await import('@/lib/document-dossier-ports');
    const { loadPatientDossier } = await import('@/lib/document-dossier-session');
    const { latestAppliedOutcome, dossierFactFingerprint, dossierFactRef, unreadableClinicalRow } = await import('@/lib/domain/documents/dossier-import');
    const ports = createDossierPorts();
    const vista = await loadPatientDossier(ports, r.id, signal);
    const documenti = vista?.documents.filter(d => d.record.source.sha256 === p.sha256);
    const doc = documenti?.[0];
    if (!vista || !doc || documenti?.length !== 1 || doc.attachment.patientId !== r.id || !doc.attachment.currentness
        || !doc.textVerified || !doc.text || !doc.preservationCurrent || doc.coverage.gaps.includes('identity_conflict') || doc.record.pendingWrites?.length) return null;
    const codici = doc.record.identity.taxCodes.filter(c => c.role === 'patient_cf');
    if (!codici.length || codici.some(c => !c.checksumValid || c.value !== p.cf)) return null;
    const bytes = await ports.readAttachmentBytes(doc.attachment.id, r.id, signal);
    if (!bytes || await ports.sha256(bytes) !== p.sha256) return null;
    const prova = [doc.attachment.id, doc.attachment.currentness, p.sha256];
    let entry: { id: string; version: number } | undefined;
    const fatti = doc.record.facts.filter(f => f.decision === 'accepted');
    if ('riepilogo' in p) {
        const { current, assessments, invalidDocuments } = vista;
        const fonte = Object.fromEntries([...Map.groupBy(fatti, f => f.kind)].map(([kind, gruppo]) => {
            const stati = Map.groupBy(gruppo, f => assessments.get(dossierFactRef(doc.attachment.id, f.factId))?.status ?? 'unknown');
            return [kind, Object.fromEntries([...stati].map(([stato, elenco]) => [stato, elenco.length]))];
        }));
        const scheda = Object.fromEntries(Object.entries(current).map(([k, lista]) => [k, lista.length]));
        const senzaCodice = { diagnosi: current.diagnoses.filter(d => !d.code || !d.system).length,
            terapie: current.therapies.filter(t => !t.atc).length, parametri: current.observations.filter(o => !o.code).length,
            ausili: current.prostheticPrescriptions.filter(a => !a.isoCode).length };
        return { riepilogo: { fonte, scheda, senzaCodice, documentiIlleggibili: invalidDocuments, daRivedere: doc.coverage.gaps,
            terapieDaVerificare: current.therapies.filter(t => t.status === 'unverified').length } };
    }
    const testo = doc.text;
    const verifica = (candidati: typeof fatti) => {
        const [f] = candidati;
        if (candidati.length !== 1 || !f?.evidence || f.negated || f.values.subject === 'familiare' || f.values.contextReview) return null;
        const voce = latestAppliedOutcome(doc.record, f.factId);
        if (voce?.outcome !== 'applied' || voce.factFingerprint !== dossierFactFingerprint(f)) return null;
        prova.push(JSON.stringify([voce.target, voce.recordId, voce.factFingerprint]));
        const { start, end } = f.evidence;
        const citazione = testo.slice(start, end).replace(/\s+/gu, ' ').trim();
        const coincide = (s: string) => s.startsWith(citazione) && /^[.)]{0,2}$/u.test(s.slice(citazione.length))
            && testo.slice(start).replace(/\s+/gu, ' ').trimStart().startsWith(s);
        const diario = voce.target === 'entries' && vista.current.entries.find(e => e.id === voce.recordId
            && e.dossierFactRef === dossierFactRef(doc.attachment.id, f.factId));
        if (diario && diario.version) {
            entry = { id: diario.id, version: diario.version };
            prova.push(JSON.stringify(entry));
        }
        return { f, voce, citazione, coincide, diario };
    };
    const patch: Partial<Pick<Patient, 'phone' | 'caregiver' | 'address' | 'diagnoses'>> = {};
    const campi: string[] = [];
    let terapia: Omit<Therapy, 'createdAt'> | undefined;
    if ('terapia' in p) {
        const { db } = await import('@/lib/db');
        const { sameDrug, identityName, sameClinicalText } = await import('@/lib/domain/documents/dossier-clinical-equality');
        if (vista.current.therapies.some(unreadableClinicalRow)) return null;
        const { farmaco: drugName, posologia: dosage, fonte, principio: activePrinciple, atc } = p.terapia;
        const frase = `Assunzione da verificare. ${drugName}, ${dosage}. ${fonte} ${activePrinciple} (ATC ${atc}).`;
        const esito = verifica(fatti.filter(f => f.kind === 'anamnesis' && f.values.text === frase));
        if (!esito?.diario || !esito.diario.version || !esito.coincide(frase) || esito.f.values.preparedCheck !== 'verified' || !esito.f.values.date) return null;
        const id = hash([r.id, identityName(activePrinciple)]);
        const attesa = { id, patientId: r.id, drugName, activePrinciple, atc, dosage, status: 'unverified' as const,
            startDate: null, motivation: `${esito.f.values.date} · ${fonte}` };
        const [presente, altra] = vista.current.therapies.filter(t => sameDrug(t, attesa) || sameClinicalText(t.atc, atc));
        if (presente) {
            const letta = (await db.therapies.query({ patientId: r.id }).toArray({ signal, rejectAuthUnavailable: true })).find(t => t.id === presente.id);
            if (altra || !letta || letta.sourceEntryId !== esito.diario.id || letta.deletedAt || letta.endDate || letta.reportedOn || letta.reportSource
                || !Object.entries(attesa).every(([key, v]) => Reflect.get(letta, key) === v)) return null;
        } else {
            terapia = attesa;
            campi.push('terapia da verificare');
        }
    } else if ('diagnosi' in p) {
        const { checkWhoCode } = await import('@/lib/icd-code-check-client');
        const { sameDay, sameClinicalText } = await import('@/lib/domain/documents/dossier-clinical-equality');
        if (!Array.isArray(r.diagnoses) || r.diagnoses.some(unreadableClinicalRow)) return null;
        const lista = [...r.diagnoses];
        const usati = new Set<string>();
        for (const { descrizione, codice, titolo } of p.diagnosi) {
            const uguale = (valore?: string) => sameClinicalText(valore, descrizione);
            const esito = verifica(fatti.filter(f => f.kind === 'diagnosis' && uguale(f.values.description)));
            const [d, altro] = lista.filter(x => uguale(x.description) || sameClinicalText(x.system, 'ICD-11') && sameClinicalText(x.code, codice));
            if (!esito || esito.voce.target !== 'patient_diagnoses' || esito.f.values.preparedCheck !== 'verified' || esito.f.values.code || esito.f.values.description !== descrizione
                || !esito.citazione.includes(descrizione) || !d || altro || d.description !== descrizione
                || !esito.f.values.date || !sameDay(d.date, esito.f.values.date) || usati.has(codice)) return null;
            usati.add(codice);
            const { entry, receipt } = await checkWhoCode(codice, undefined, signal);
            if (entry?.stemTitle !== titolo || receipt.source !== 'embedded') return null;
            const { releaseId, language, bindingId, datasetSnapshotId } = receipt;
            if (d.code === codice && d.system === 'ICD-11') continue;
            if (d.code || d.system || d.reference || d.canonicalUri) return null;
            const updated = { ...d, code: codice, system: 'ICD-11', canonicalUri: entry.stemUri, reference: { releaseId, language, bindingId, datasetSnapshotId } };
            delete updated.attestation;
            lista[lista.indexOf(d)] = updated;
            campi.push('diagnosi');
        }
        if (campi.length) patch.diagnoses = lista;
    } else {
        const valori = { phone: p.telefono, address: p.indirizzo, caregiver: p.caregiver };
        for (const [chiave, nome] of [['phone', 'telefono'], ['address', 'indirizzo'], ['caregiver', 'caregiver']] as const) {
            if (r[chiave] === valori[chiave]) continue;
            if (r[chiave]) return null;
            patch[chiave] = valori[chiave];
            campi.push(nome);
        }
        const esito = verifica(fatti.filter(f => f.kind === 'care_context' && /\bTelefono\b/iu.test(f.values.text ?? '')));
        if (!esito?.diario || !esito.diario.version) return null;
        const frase = esito.f.values.text ?? '';
        if (frase !== `Telefono personale: ${p.telefono} | Residenza: ${p.indirizzo} | Caregiver: ${p.caregiver}`) {
            if (campi.length || !riscontroTesto(frase, p) || !esito.coincide(frase)) return null;
            return { patch, campi, prova, riscontro: 'testo libero' };
        }
        if (esito.citazione !== frase) return null;
    }
    const therapies = terapia && vista.current.therapies.map(({ id, version }) => ({ id, version })).sort((a, b) => a.id.localeCompare(b.id));
    const snapshot = { attachmentId: doc.attachment.id, currentness: doc.attachment.currentness, entry, therapies };
    return { patch, campi, prova, terapia, snapshot };
}

async function scheda(p: Patient, signal: AbortSignal) {
    const { db } = await import('@/lib/db');
    const { unreadableClinicalRow } = await import('@/lib/domain/documents/dossier-import');
    const patientId = p.id;
    const options = { signal, rejectAuthUnavailable: true };
    const [terapie, prescrizioni, prestazioni, ausili, diario] = await Promise.all([
        db.therapies.query({ patientId }).toArray(options), db.servicePrescriptions.query({ patientId }).toArray(options),
        db.servicePrescriptionItems.query({ patientId }).toArray(options), db.prostheticPrescriptions.query({ patientId }).toArray(options),
        db.entries.query({ patientId }).toArray(options),
    ]);
    function proprie<T extends { patientId: string; deletedAt?: Date | null }>(righe: T[]) {
        return righe.filter(r => r.patientId === patientId && !r.deletedAt);
    }
    const invalidita = proprie(diario).filter(r => z.object({ dossier: z.object({ kind: z.literal('invalidity') }) }).safeParse(r.metadata).success)
        .map(({ date, title, content, attachments }) => ({ date, title, content, attachments }));
    const profilo = { diagnosi: p.diagnoses ?? [], esenzioni: p.exemptions ?? [], dettagliEsenzioni: p.exemptionDetails ?? [], allergie: p.allergies ?? [] };
    if (Object.values(profilo).some(v => !Array.isArray(v)) || [...terapie, ...prescrizioni, ...prestazioni, ...ausili, ...proprie(diario)].some(unreadableClinicalRow)) {
        throw new Error('Scheda non leggibile.');
    }
    return { ...profilo, terapie: proprie(terapie), prescrizioni: proprie(prescrizioni), prestazioni: proprie(prestazioni), ausili: proprie(ausili), invalidita };
}

function richiestaDocumenti(p: Richiesta | z.output<typeof documentiRichiesti>): p is z.output<typeof documentiRichiesti> { return Array.isArray(p.sha256); }

export async function riconcilia(p: Richiesta | z.output<typeof documentiRichiesti> | z.output<typeof identita>, fissaSede: (id: string) => void) {
    const { db, ApiConflictError, ApiWriteRejectedError } = await import('@/lib/db');
    const signal = db.getSessionReadSignal();
    const sede = (await contesto(signal)).ambulatoryId;
    fissaSede(sede);
    const leggi = async () => {
        const indice = trovaPersona(await db.patients.query({ metadataOnly: true }).toArray({ signal, rejectAuthUnavailable: true }), p);
        if (!indice) return null;
        const riga = await db.patients.get(indice.id, { signal });
        return riga && riga.id === indice.id && riga.version === indice.version ? trovaPersona([riga], p) : null;
    };
    const r = await leggi();
    const blocco = { esito: 'da verificare' };
    if (!r || !r.version || r.birthDatePrecision !== 'exact') return blocco;
    if (!('sha256' in p) || richiestaDocumenti(p)) {
        const risultato = 'sha256' in p ? { esito: 'documenti', documenti: await (await import('./documenti')).documenti(
            (await import('@/lib/document-dossier-ports')).createDossierPorts(), r.id, p.sha256, signal) }
            : { esito: 'scheda', ...await scheda(r, signal) };
        const dopo = await leggi();
        if (!dopo || dopo.id !== r.id || dopo.version !== r.version || (await contesto(signal)).ambulatoryId !== sede) return blocco;
        return risultato;
    }
    const previsto = await piano(p, r, signal);
    if (!previsto || (await contesto(signal)).ambulatoryId !== sede) return blocco;
    const riletta = await leggi();
    if (!riletta || riletta.id !== r.id || riletta.version !== r.version) return blocco;
    if (previsto.riepilogo) return { esito: 'riepilogo', ...previsto.riepilogo };
    const { patch, campi, prova, riscontro, terapia } = previsto;
    if (!campi.length) return { esito: 'invariato', riscontro };
    const reconciliation = { ambulatoryId: sede, patientVersion: r.version, ...previsto.snapshot };
    const conferma = hash([r.id, reconciliation, prova, patch, terapia, { ...p, conferma: undefined }]);
    if (!p.conferma) return { esito: 'anteprima', campi, conferma };
    if (p.conferma !== conferma) return blocco;
    signal.throwIfAborted();
    const incerto = { esito: 'incerto' };
    try {
        if (terapia) {
            const nuova = { ...terapia, createdAt: new Date(), reconciliation };
            await db.therapies.add(nuova, { signal });
        } else {
            const aggiornamento = { ...patch, version: r.version, updatedAt: new Date(), reconciliation };
            await db.patients.update(r.id, aggiornamento, { signal });
        }
        const dopo = await leggi();
        if (!dopo || dopo.id !== r.id || dopo.version !== r.version + (terapia ? 0 : 1)
            || !Object.entries(patch).every(([key, val]) => isDeepStrictEqual(Reflect.get(dopo, key), val))
        ) return incerto;
        const rilettura = await piano(p, dopo, signal);
        if (!rilettura || rilettura.riepilogo || rilettura.campi.length || !isDeepStrictEqual(rilettura.prova, prova) || (await contesto(signal)).ambulatoryId !== sede) return incerto;
        return { esito: 'verificato', compilati: campi.length };
    } catch (errore) { return errore instanceof ApiConflictError || errore instanceof ApiWriteRejectedError ? blocco : incerto; }
}
