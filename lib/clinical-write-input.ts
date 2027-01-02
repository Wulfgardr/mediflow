import { isRecord } from './is-record';
import { canIncrementVersion } from './version-concurrency';

export const clinicalJsonObject = (value: unknown) => isRecord(value) ? value : null;
export const incrementableVersion = (value: unknown) => canIncrementVersion(value) ? value : null;

export function clinicalDateValue(value: unknown, nullable = false): boolean {
    if (nullable && (value === null || value === '')) return true;
    return (typeof value === 'number' || typeof value === 'string' && value.trim().length > 0)
        && Number.isFinite(new Date(value).getTime());
}
