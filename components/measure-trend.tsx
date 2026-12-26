import type { Observation } from '@/lib/db';
import { measuredNumber } from '@/lib/observation-range';
import { observationSeriesKey } from '@/lib/patient-quadro';
import styles from './twin-synoptic-sheet.module.css';

type Point = { time: number; value: number | null };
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
        if (Number.isFinite(time)) series.push({ time, value: measuredNumber(item) });
    }
    for (const series of groups.values()) {
        series.sort((left, right) => left.time - right.time);
        series.splice(0, series.slice(-8).some(point => point.value !== null) ? Math.max(0, series.length - 8) : series.length);
    }
    seriesBySnapshot.set(observations, byId);
    return byId.get(latestId) ?? [];
}

export function MeasureTrend({ series, critical, width = 64, height = 20 }: { series: readonly Point[]; critical: boolean; width?: number; height?: number }) {
    if (series.length < 2) return null;
    const values = series.flatMap(point => point.value ?? []);
    const low = Math.min(...values);
    const span = Math.max(...values) - low || 1;
    const first = series[0].time;
    const range = series[series.length - 1].time - first || 1;
    let segment: string[] = [];
    const segments = [segment];
    for (const { time, value } of series) {
        if (value === null) segments.push(segment = []);
        else segment.push(`${(((time - first) / range) * (width - 4) + 2).toFixed(1)},${(height - 2 - ((value - low) / span) * (height - 4)).toFixed(1)}`);
    }
    return <svg className={styles.trend} data-critical={critical ? 'true' : undefined} width={width} height={height} viewBox={`0 0 ${width} ${height}`} aria-hidden="true" focusable="false">
        {segments.filter(points => points.length > 1).map((points, index) => <polyline key={index} points={points.join(' ')} fill="none" strokeWidth="1.5" strokeLinecap="round" strokeLinejoin="round" />)}
        <path d={segments.flat().map(point => `M${point}h0`).join('')} strokeWidth="3" strokeLinecap="square" />
    </svg>;
}
