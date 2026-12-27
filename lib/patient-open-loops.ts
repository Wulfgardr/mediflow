
import { resolveStaticTerminology } from './terminology';

export const RESULTS_PENDING_AFTER_DAYS = 14;
export const MIN_POINTS = 3;
export const STALL_FACTOR = 1.5;
/* Intervalli sotto un giorno non descrivono una cadenza osservativa. */
export const MIN_TYPICAL_INTERVAL_DAYS = 1;
export const MAX_TYPICAL_INTERVAL_DAYS = 180;

const DAY_MS = 24 * 60 * 60 * 1000;
const REPORT_AWAITED_STATUSES = new Set(['prescribed', 'booked', 'performed']);

export type OpenLoopStatus = {
    sinceDate: Date;
    elapsedDays: number;
    typicalIntervalDays?: number;
};

export type ResultsPendingOpenLoop = {
    kind: 'results_pending';
    patientId: string;
    label: string;
    status: OpenLoopStatus;
    sourceRef: {
        type: 'service_prescription_item';
        id: string;
        prescriptionId: string;
        serviceName: string;
        code?: never;
        codeSystem?: never;
    };
    readOnly?: true;
    suggestedAction: 'insert_results' | null;
};

export type SeriesStalledOpenLoop = {
    kind: 'series_stalled';
    patientId: string;
    label: string;
    status: OpenLoopStatus & { typicalIntervalDays: number };
    sourceRef: {
        type: 'observation_series';
        code: string;
        codeSystem: string;
        id?: never;
        prescriptionId?: never;
        serviceName?: never;
    };
    suggestedAction: 'insert_measurement';
};

export type OpenLoop = ResultsPendingOpenLoop | SeriesStalledOpenLoop;

export type OpenLoopGroup = {
    prescriptionId: string;
    prescribedAt: Date;
    loops: ResultsPendingOpenLoop[];
};

export type OpenLoopProjection = {
    groups: OpenLoopGroup[];
    standaloneLoops: OpenLoop[];
};

export type OpenLoopServicePrescriptionItem = {
    id: string;
    patientId: string;
    prescriptionId: string;
    status: string;
    codeSystem?: string | null;
    serviceCode?: string | null;
    scheduledAt?: Date | string | null;
    performedAt?: Date | string | null;
    reportReceivedAt?: Date | string | null;
    createdAt?: Date | string | null;
    serviceName: string;
};

export type OpenLoopServicePrescription = {
    id: string;
    prescribedAt: Date | string;
    patientId?: string;
    serviceName?: string;
    status?: string;
    scheduledAt?: Date | string | null;
    performedAt?: Date | string | null;
    reportReceivedAt?: Date | string | null;
};

export type OpenLoopObservation = {
    patientId: string;
    codeSystem: string;
    code: string;
    display: string;
    observedAt: Date | string;
    deletedAt?: Date | string | null;
    servicePrescriptionItemId?: string | null;
};

function validDate(value: Date | string | null | undefined): Date | null {
    if (!value) return null;
    const date = value instanceof Date ? value : new Date(value);
    return Number.isNaN(date.getTime()) ? null : date;
}

function median(values: number[]): number {
    const sorted = [...values].sort((left, right) => left - right);
    const center = sorted.slice(Math.floor((sorted.length - 1) / 2), Math.floor(sorted.length / 2) + 1);
    return center.reduce((sum, value) => sum + value, 0) / center.length;
}

/* Una giornata clinica contribuisce una sola volta alla cadenza. */
function utcDayIndex(date: Date): number {
    return Math.floor(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()) / DAY_MS);
}

type ReportLink = Pick<OpenLoopObservation, 'patientId' | 'deletedAt' | 'servicePrescriptionItemId'>;

export function waitsForReport(observations: readonly ReportLink[]) {
    const linked = new Set(observations.filter(row => !row.deletedAt && row.servicePrescriptionItemId)
        .map(row => JSON.stringify([row.patientId, row.servicePrescriptionItemId])));
    return (item: OpenLoopServicePrescriptionItem, legacy = false) => REPORT_AWAITED_STATUSES.has(item.status)
        && !(legacy ? validDate(item.reportReceivedAt) : linked.has(JSON.stringify([item.patientId, item.id])));
}

/**
 * Proietta attese locali dai record gia presenti. Le soglie descrivono solo il
 * calendario dei record, non una priorita o raccomandazione clinica.
 */
export function pendingReports(input: {
    items: OpenLoopServicePrescriptionItem[];
    prescriptions?: OpenLoopServicePrescription[];
    observations: ReportLink[];
    now: Date;
}) {
    const waiting = waitsForReport(input.observations);
    const loops: ResultsPendingOpenLoop[] = [];
    let recent = 0, complete = true;
    const parents = new Map(input.prescriptions?.map(row => [row.id, row]));
    const withItems = new Set(input.items.map(item => item.prescriptionId));
    const items = [...input.items];
    for (const row of parents.values()) {
        if (withItems.has(row.id) || !row.serviceName || !row.patientId || !row.status) continue;
        items.push({ ...row, prescriptionId: row.id, patientId: row.patientId, serviceName: row.serviceName, status: row.status });
    }
    for (const item of items) {
        /*
         * Qui la domanda è «quale referto manca»: prescritta, prenotata o eseguita
         * restano aperte finché non arriva il referto. La lista delle prescrizioni
         * risponde invece a «cosa resta da fare» e considera chiusa l'eseguita
         * (components/service-prescription-manager.tsx, openCount). Decisione del
         * 1/11/2026, WUL-799.
         */
        const parent = parents.get(item.prescriptionId);
        const readOnly = !withItems.has(item.prescriptionId);
        if (!waiting(item, readOnly)) continue;
        const performed = item.status === 'performed';
        const referenceDate = [performed ? item.performedAt : null, item.scheduledAt, parent?.scheduledAt, parent?.prescribedAt, item.createdAt]
            .map(validDate).find(date => date && (!performed || date <= input.now));
        if (!referenceDate) { complete = false; continue; }
        const elapsedDays = Math.floor((input.now.getTime() - referenceDate.getTime()) / DAY_MS);
        if (elapsedDays < 0) continue;
        if (elapsedDays < RESULTS_PENDING_AFTER_DAYS) { recent++; continue; }
        const terminology = item.codeSystem?.trim().toUpperCase() === 'LOINC' && item.serviceCode
            ? resolveStaticTerminology('LOINC', item.serviceCode)
            : null;
        const serviceName = terminology?.displayIt ?? terminology?.display ?? item.serviceName;

        loops.push({
            kind: 'results_pending',
            patientId: item.patientId,
            label: serviceName,
            status: { sinceDate: referenceDate, elapsedDays },
            sourceRef: {
                type: 'service_prescription_item',
                id: item.id,
                prescriptionId: item.prescriptionId,
                serviceName,
            },
            ...(readOnly ? { readOnly: true, suggestedAction: null } as const : { suggestedAction: 'insert_results' } as const),
        });
    }

    return { loops, recent, complete };
}

export function deriveOpenLoops(input: {
    items: OpenLoopServicePrescriptionItem[];
    prescriptions?: OpenLoopServicePrescription[];
    observations: OpenLoopObservation[];
    now: Date;
}): OpenLoop[] {
    const loops: OpenLoop[] = pendingReports(input).loops;
    const observations = input.observations.filter(row => !row.deletedAt).flatMap(row => {
        const observedDate = validDate(row.observedAt);
        return observedDate ? [{ ...row, observedDate }] : [];
    });
    const seriesByPerson = Map.groupBy(observations, row => JSON.stringify([row.patientId, row.codeSystem, row.code]));
    for (const series of seriesByPerson.values()) {
        series.sort((left, right) => left.observedDate.getTime() - right.observedDate.getTime());
        const days = [...new Set(series.map(row => utcDayIndex(row.observedDate)))];
        const latest = series.at(-1);
        if (!latest || days.length < MIN_POINTS) continue;
        const intervals: number[] = [];
        days.reduce((previous, day) => {
            intervals.push(day - previous);
            return day;
        });
        const typicalIntervalDays = median(intervals);
        if (typicalIntervalDays < MIN_TYPICAL_INTERVAL_DAYS || typicalIntervalDays > MAX_TYPICAL_INTERVAL_DAYS) continue;

        const thresholdDays = typicalIntervalDays * STALL_FACTOR;
        const elapsedDays = (input.now.getTime() - latest.observedDate.getTime()) / DAY_MS;
        if (elapsedDays <= thresholdDays) continue;

        loops.push({
            kind: 'series_stalled',
            patientId: latest.patientId,
            label: latest.display,
            status: {
                sinceDate: latest.observedDate,
                elapsedDays: Math.floor(elapsedDays),
                typicalIntervalDays,
            },
            sourceRef: {
                type: 'observation_series',
                codeSystem: latest.codeSystem,
                code: latest.code,
            },
            suggestedAction: 'insert_measurement',
        });
    }

    return loops.sort((left, right) => left.status.sinceDate.getTime() - right.status.sinceDate.getTime());
}

/** Raggruppa le attese per il contenitore prescrizione senza mutare i record. */
export function deriveOpenLoopProjection(input: {
    items: OpenLoopServicePrescriptionItem[];
    prescriptions: OpenLoopServicePrescription[];
    observations: OpenLoopObservation[];
    now: Date;
}): OpenLoopProjection {
    const loops = deriveOpenLoops(input);
    const pending = loops.filter(loop => loop.kind === 'results_pending');
    const pendingByPrescription = Map.groupBy(pending, loop => loop.sourceRef.prescriptionId);
    const standaloneLoops: OpenLoop[] = loops.filter(loop => loop.kind === 'series_stalled');

    const groups = input.prescriptions
        .map((prescription): OpenLoopGroup | null => {
            const prescribedAt = validDate(prescription.prescribedAt);
            const groupLoops = pendingByPrescription.get(prescription.id);
            if (!prescribedAt || !groupLoops?.length) return null;
            pendingByPrescription.delete(prescription.id);
            return { prescriptionId: prescription.id, prescribedAt, loops: groupLoops };
        })
        .filter((group): group is OpenLoopGroup => group !== null)
        .sort((left, right) => left.prescribedAt.getTime() - right.prescribedAt.getTime());

    return { groups, standaloneLoops: standaloneLoops.concat(...pendingByPrescription.values()) };
}
