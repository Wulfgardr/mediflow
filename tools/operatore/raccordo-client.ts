import { randomBytes } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { db } from '@/lib/db';
import { LOINC_LAB_TABLE } from '@/lib/generated-loinc-lab-catalog';
import { preservationIsCurrent, readDossierRecord } from '@/lib/domain/documents/dossier-import';
import { checkAuthHealthRequest, clientArchiveGeneration } from '@/lib/security/client-auth-api';
import { contesto } from './anagrafica';
import { leggibile, type Documento, type Fonti } from './raccordo';
import { esitoVisita } from './raccordo-visita';

const tipoDocumento = z.enum(['pdf', 'image', 'office', 'text', 'signed_p7m', 'archive', 'email', 'empty', 'unknown']);

function chiave(dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const file = path.join(dir, 'raccordo.key');
    try { writeFileSync(file, randomBytes(32), { mode: 0o600, flag: 'wx' }); }
    catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'EEXIST')) throw error; }
    const bytes = readFileSync(file);
    if (bytes.length !== 32) throw new Error('unavailable');
    return bytes;
}

export function fontiRaccordo(dir: string, actor: string, archive_generation: string, revision: string, fissaSede: (id: string) => void): Fonti {
    const signal = db.getSessionReadSignal();
    const options = { signal, rejectAuthUnavailable: true };
    async function documents(patientId: string) {
        const attachments = await db.attachments.query({ patientId, metadataOnly: true }).toArray(options);
        const rows: Documento[] = [];
        let excluded = 0;
        for (const a of attachments) {
            if (a.patientId !== patientId) throw new Error('unavailable');
            leggibile(a.parseEvidenceArtifactSnapshot);
            const read = readDossierRecord(a.parseEvidenceArtifactSnapshot);
            if (read.status !== 'present' || !read.record.documentDate || !a.currentness
                || !preservationIsCurrent(read.record, a.currentness.sourceRef)) { excluded++; continue; }
            const { source, documentDate } = read.record;
            const date = z.iso.date().safeParse(documentDate.value);
            const kind = tipoDocumento.safeParse(source.kind);
            if (!date.success || !kind.success) { excluded++; continue; }
            rows.push({ id: a.id, date: date.data, kind: kind.data, sha256: source.sha256, revision: a.currentness.revision,
                ...('taint' in source && typeof source.taint === 'boolean' ? { taint: source.taint } : {}) });
        }
        return { rows: rows.sort((a, b) => a.date.localeCompare(b.date) || a.id.localeCompare(b.id)), excluded };
    }
    return {
        actor, archive_generation, revision, key: chiave(dir), documents,
        async context() {
            if (!db.isKeySet() || signal.aborted) throw new Error('locked');
            const check = await checkAuthHealthRequest({ fresh: true });
            if (!check.response.ok || check.controlState !== 'accepted' || check.payload?.hasSession !== true || check.payload.status !== 'ok') throw new Error('locked');
            const site_id = (await contesto(signal)).ambulatoryId;
            signal.throwIfAborted();
            fissaSede(site_id);
            return { site_id, archive_generation: clientArchiveGeneration() };
        },
        patients: () => db.patients.query({ metadataOnly: true }).toArray(options),
        patient: id => db.patients.get(id, { signal }),
        entries: patientId => db.entries.query({ patientId }).toArray(options),
        outcome: (p, id) => esitoVisita(p, id, actor, archive_generation, signal),
        async summary(p, fields) {
            const patientId = p.id;
            function own<T extends { patientId: string; deletedAt?: Date | null }>(rows: T[]) {
                const result = rows.filter(r => r.patientId === patientId && !r.deletedAt);
                leggibile(result);
                return result;
            }
            const data: Awaited<ReturnType<Fonti['summary']>> = {};
            for (const field of fields) {
                switch (field) {
                    case 'allergies': data[field] = (p.allergies ?? []).map(({ substance, reaction, severity }) => ({ substance, reaction, severity })); break;
                    case 'active_problems': data[field] = (p.diagnoses ?? []).map(({ code, description, system }) => ({ code, description, system })); break;
                    case 'care_flags': data[field] = { adi: p.isAdi ?? null }; break;
                    case 'active_medications':
                        data[field] = own(await db.therapies.query({ patientId }).toArray(options)).filter(t => t.status === 'active')
                            .map(({ drugName, dosage, startDate, reportedOn }) => ({ drugName, dosage, startDate, reportedOn }));
                        break;
                    case 'recent_labs':
                        data[field] = own(await db.observations.query({ patientId }).toArray(options))
                            .filter(o => LOINC_LAB_TABLE.some(l => l.status === 'attivo' && l.code === o.code))
                            .sort((a, b) => b.observedAt.getTime() - a.observedAt.getTime()).slice(0, 10)
                            .map(({ code, value, unitCode, observedAt }) => ({ code, value, unitCode, observedAt }));
                        break;
                    case 'recent_visits':
                        data[field] = own(await db.entries.query({ patientId }).toArray(options)).filter(e => e.type === 'visit')
                            .sort((a, b) => b.date.getTime() - a.date.getTime()).slice(0, 10).map(({ date, setting }) => ({ date, setting }));
                        break;
                    case 'document_counts': {
                        const { rows, excluded } = await documents(patientId);
                        data[field] = { dated: rows.length, excluded };
                        break;
                    }
                }
            }
            return data;
        },
    };
}
