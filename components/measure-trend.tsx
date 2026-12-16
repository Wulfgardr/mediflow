import type { Observation } from '@/lib/db';
import { toNumericValue } from '@/lib/observation-range';
import { observationSeriesKey } from '@/lib/patient-quadro';
import styles from './twin-synoptic-sheet.module.css';

const width = 64;
const height = 20;

type Point = { time: number; value: number };
const seriesBySnapshot = new WeakMap<readonly Observation[], Map<string, Point[]>>();

export function measureSeries(observations: readonly Observation[], latestId: string): readonly Point[] {
    const cached = seriesBySnapshot.get(observations);
    if (cached) return cached.get(latestId) ?? [];

    const byId = new Map<string, Point[]>();
    const groups = new Map<string, Point[]>();
    for (const item of observations) {
        const key = JSON.stringify([item.patientId, observationSeriesKey(item)]);
        const series = groups.get(key) ?? [];
        groups.set(key, series);
        if (!byId.has(item.id)) byId.set(item.id, series);
        if (item.deletedAt) continue;
        const time = new Date(item.observedAt).getTime();
        const value = toNumericValue(item.value);
        if (Number.isFinite(time) && value !== null) series.push({ time, value });
    }
    for (const series of groups.values()) {
        series.sort((left, right) => left.time - right.time);
        series.splice(0, Math.max(0, series.length - 8));
    }
    seriesBySnapshot.set(observations, byId);
    return byId.get(latestId) ?? [];
}

export function MeasureTrend({ series, critical }: { series: readonly Point[]; critical: boolean }) {
    if (series.length < 2) return null;
    const values = series.map(point => point.value);
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    const first = series[0].time;
    const range = series[series.length - 1].time - first || 1;
    const points = series.map(point => `${(((point.time - first) / range) * (width - 2) + 1).toFixed(1)},${(height - 2 - ((point.value - low) / span) * (height - 4)).toFixed(1)}`).join(' ');
    return <svg className={styles.trend} data-critical={critical ? 'true' : undefined} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        <polyline points={points} fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />
    </svg>;
}
