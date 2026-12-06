import { createHash } from 'node:crypto';
import type { SummaryContext } from './patient-summary-context';

export function patientSummarySourceSignature(context: SummaryContext): string {
    const canonical = JSON.stringify({
        schemaVersion: context.schemaVersion,
        patientId: context.patientId,
        moment: context.moment,
        lastVisit: context.lastVisit,
        lines: context.lines.map(line => [line.number, line.parent, line.section, line.kind, line.text, line.date, [...line.sources]]),
    });
    return createHash('sha256').update(canonical, 'utf8').digest('hex');
}
