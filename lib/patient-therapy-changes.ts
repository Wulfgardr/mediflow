import { clinicalDayNumberInRome } from './clinical-date';
import type { ClinicalEntry, Therapy } from '@/lib/db';

export function recordDate(value: Date | null | undefined): Date | null {
    if (!value) return null;
    const date = new Date(value);
    return Number.isFinite(date.getTime()) ? date : null;
}

export function projectVisitReference(patientId: string, entries: readonly ClinicalEntry[], readAt: Date, opening?: ReadonlySet<string>) {
    let latest: { id: string; date: Date; author?: string } | null = null;
    let undated = false, seen = new Date(0);
    for (const entry of entries) {
        if (entry.patientId !== patientId || entry.type !== 'visit' || entry.deletedAt || (opening && !opening.has(entry.id))) continue;
        const date = recordDate(entry.createdAt);
        if (!date || date > readAt) {
            undated = true;
            continue;
        }
        const held = recordDate(entry.date);
        const day = held && held.toISOString().slice(0, 10) < date.toISOString().slice(0, 10) ? held : date;
        if (day > seen) seen = day;
        if (!latest || date > latest.date) latest = { id: entry.id, date, author: entry.recordedBy?.trim() || undefined };
    }
    return { latest: latest && { ...latest, seen }, undated };
}

export function therapyRecordDate(therapy: Pick<Therapy, 'status' | 'version' | 'createdAt' | 'updatedAt'>): Date | null {
    return recordDate(therapy.status !== 'active' || (therapy.version ?? 1) > 1 ? therapy.updatedAt : therapy.createdAt);
}

export function projectTherapyRecordUpdates(patientId: string, therapies: readonly Therapy[], readAt: Date) {
    return therapies.flatMap(therapy => {
        if (therapy.patientId !== patientId || therapy.deletedAt) return [];
        const changed = (therapy.version ?? 1) > 1;
        const date = therapyRecordDate(therapy);
        if (!date || date > readAt) return [];
        const label = therapy.status === 'unverified' ? 'Da verificare' : therapy.status === 'suspended' ? 'Sospesa' : therapy.status === 'completed' ? 'Conclusa' : changed ? 'Aggiornata'
            : clinicalDayNumberInRome(therapy.startDate) === clinicalDayNumberInRome(date) ? 'Avviata' : 'Registrata';
        return [{ therapy, date, label }];
    }).sort((a, b) => b.date.getTime() - a.date.getTime());
}
