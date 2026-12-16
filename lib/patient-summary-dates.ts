import type { ProstheticPrescription, ServicePrescription, Therapy } from '@/lib/db';
import { recordDate } from './patient-therapy-changes';

export type SummaryDateRole =
    | 'registrata' | 'iniziata' | 'prescritta' | 'prenotata' | 'eseguita' | 'refertata' | 'misurata'
    | 'arrivato' | 'datato' | 'previsto' | 'decorrenza' | 'collaudata';

export const SUMMARY_DATE_ROLE_LABELS: Readonly<Record<SummaryDateRole, string>> = {
    registrata: 'registrata il',
    iniziata: 'iniziata il',
    prescritta: 'prescritta il',
    prenotata: 'prenotata per il',
    eseguita: 'eseguita il',
    refertata: 'refertata il',
    misurata: 'misurata il',
    arrivato: 'arrivato il',
    datato: 'documento del',
    previsto: 'previsto per il',
    decorrenza: 'dal',
    collaudata: 'collaudata il',
};

export type SummaryDateGap = 'inizio_non_noto' | 'scadenza_non_registrata' | 'collaudo_non_registrato';

export const SUMMARY_DATE_GAP_LABELS: Readonly<Record<SummaryDateGap, string>> = {
    inizio_non_noto: 'data d’inizio non nota',
    scadenza_non_registrata: 'scadenza non registrata',
    collaudo_non_registrato: 'collaudo non registrato',
};

export type SummaryDate = Readonly<{ role: SummaryDateRole; at: Date }>;

export type SummaryDating = Readonly<{ date: Date | null; dates: readonly SummaryDate[]; gaps?: readonly SummaryDateGap[] }>;

export function isoDay(date: Date): string {
    return date.toISOString().slice(0, 10);
}

export function dated(entries: ReadonlyArray<readonly [SummaryDateRole, Date | null | undefined]>, gaps: readonly SummaryDateGap[] = []): SummaryDating {
    const dates = entries.flatMap(([role, value]) => {
        const at = recordDate(value);
        return at ? [{ role, at }] : [];
    });
    return { date: dates[0]?.at ?? null, dates, ...(gaps.length ? { gaps } : {}) };
}

export function describeSummaryDate(date: SummaryDate): string {
    return `${SUMMARY_DATE_ROLE_LABELS[date.role]} ${isoDay(date.at)}`;
}

export function therapyDating(therapy: Pick<Therapy, 'startDate' | 'createdAt' | 'reportedOn'>, broughtByDocument: boolean): SummaryDating {
    const start = recordDate(therapy.startDate);
    const registered = recordDate(therapy.createdAt);
    const startKnown = start !== null && (therapy.reportedOn || (!broughtByDocument && (registered === null || isoDay(start) !== isoDay(registered))));
    if (startKnown) return dated([['iniziata', start], ['registrata', registered]]);
    return dated([['registrata', registered ?? start]], ['inizio_non_noto']);
}

export type ServiceState = 'richiesta' | 'prenotata' | 'eseguita' | 'refertata';

export const SERVICE_STATE_LABELS: Readonly<Record<ServiceState, string>> = {
    richiesta: 'Richiesta', prenotata: 'Prenotata', eseguita: 'Eseguita', refertata: 'Refertata',
};

export function serviceState(prescription: Pick<ServicePrescription, 'status' | 'scheduledAt' | 'performedAt' | 'reportReceivedAt'>): ServiceState | null {
    if (prescription.status === 'cancelled') return null;
    if (prescription.reportReceivedAt || prescription.status === 'report_received') return 'refertata';
    if (prescription.performedAt || prescription.status === 'performed') return 'eseguita';
    if (prescription.scheduledAt || prescription.status === 'booked') return 'prenotata';
    return 'richiesta';
}

export function serviceDating(prescription: Pick<ServicePrescription, 'prescribedAt' | 'scheduledAt' | 'performedAt' | 'reportReceivedAt'>): SummaryDating {
    return dated([
        ['prescritta', prescription.prescribedAt], ['prenotata', prescription.performedAt ? null : prescription.scheduledAt],
        ['eseguita', prescription.performedAt], ['refertata', prescription.reportReceivedAt],
    ]);
}

export function prostheticDating(prescription: Pick<ProstheticPrescription, 'prescribedAt' | 'collaudoAt' | 'status'>): SummaryDating {
    const delivered = prescription.status === 'delivered' || prescription.status === 'tested';
    return dated([['prescritta', prescription.prescribedAt], ['collaudata', prescription.collaudoAt]],
        delivered && !recordDate(prescription.collaudoAt) ? ['collaudo_non_registrato'] : []);
}
