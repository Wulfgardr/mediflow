import { and, eq, isNull } from 'drizzle-orm';
import { reconciliationSource, reconciliationTherapy } from './dossier-acquisition-protocol';
import type { dbServer } from './db-server';
import { attachments, entries, patients, patientsToAmbulatories, therapies } from './schema';

type Tx = Parameters<Parameters<typeof dbServer.transaction>[0]>[0];

export function currentReconciliation(tx: Tx, patientId: string, value: unknown, target: 'therapy' | 'profile') {
    const proof = (target === 'therapy' ? reconciliationTherapy : reconciliationSource).safeParse(value).data;
    if (!proof) return null;
    const { currentness, entry } = proof;
    const document = tx.select({ id: attachments.id }).from(attachments)
        .innerJoin(patients, eq(patients.id, attachments.patientId))
        .innerJoin(patientsToAmbulatories, eq(patientsToAmbulatories.patientId, patients.id))
        .where(and(eq(patients.id, patientId), eq(patients.version, proof.patientVersion),
            eq(patientsToAmbulatories.ambulatoryId, proof.ambulatoryId), eq(attachments.id, proof.attachmentId),
            eq(attachments.documentSourceRef, currentness.sourceRef), eq(attachments.documentRevision, currentness.revision),
            eq(attachments.documentFreshnessEpoch, currentness.freshnessEpoch))).get();
    if (!document) return null;
    if (entry && !tx.select({ id: entries.id }).from(entries).where(and(eq(entries.id, entry.id),
        eq(entries.patientId, patientId), eq(entries.version, entry.version), isNull(entries.deletedAt))).get()) return null;
    if (proof.therapies) {
        const expected = new Map(proof.therapies.map(item => [item.id, item.version]));
        const actual = tx.select({ id: therapies.id, version: therapies.version }).from(therapies)
            .where(and(eq(therapies.patientId, patientId), isNull(therapies.deletedAt))).all();
        if (expected.size !== proof.therapies.length || expected.size !== actual.length || actual.some(t => expected.get(t.id) !== t.version)) return null;
    }
    return { sourceEntryId: entry?.id };
}

export const reconciliationConflict = { status: 409, value: { code: 'RECONCILIATION_CHANGED' } } as const;
