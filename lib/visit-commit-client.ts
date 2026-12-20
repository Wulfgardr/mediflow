import { clientArchiveGeneration } from './security/client-auth-api';
import { decisionId, type VisitCommit, type VisitReceipt } from './visit-commit-contract';

export type VisitCommitOutcome =
    | { outcome: 'committed'; receipt: VisitReceipt }
    | { outcome: 'conflict' }
    | { outcome: 'rejected'; status: number; code: string }
    | { outcome: 'uncertain' };

function isReceipt(value: unknown, command: VisitCommit): value is VisitReceipt {
    const receipt = value as Partial<VisitReceipt> | null;
    const { decision, entryAttempt } = command;
    const expected = decision ? decisionId(decision, Number(decision.previous?.split('.').at(2) ?? 0), entryAttempt) : entryAttempt;
    return receipt?.entryId === expected && typeof receipt.auditEventId === 'string'
        && typeof receipt.patientVersion === 'number' && Array.isArray(receipt.items)
        && receipt.items.length === command.items.length
        && receipt.items.every((item, index) => item.id === command.items[index].id && item.kind === command.items[index].kind
            && item.sourceEntryId === command.entryAttempt);
}

export function classifyVisitCommitResponse(status: number, body: unknown, command: VisitCommit): VisitCommitOutcome {
    if (status === 200) return isReceipt(body, command) ? { outcome: 'committed', receipt: body } : { outcome: 'uncertain' };
    const code = typeof (body as { code?: unknown } | null)?.code === 'string' ? (body as { code: string }).code : 'UNKNOWN';
    if (status === 409 && code === 'VERSION_CONFLICT') return { outcome: 'conflict' };
    if (status >= 500 || status === 408) return { outcome: 'uncertain' };
    return { outcome: 'rejected', status, code };
}

export async function sendVisitCommit(command: VisitCommit, fetcher: typeof fetch = (...args) => fetch(...args)): Promise<VisitCommitOutcome> {
    let response: Response;
    try {
        response = await fetcher(`/api/patients/${encodeURIComponent(command.patientId)}/visit-commit`, {
            method: 'POST', credentials: 'same-origin', cache: 'no-store',
            headers: { 'Content-Type': 'application/json', 'x-mediflow-archive-generation': clientArchiveGeneration() },
            body: JSON.stringify(command),
        });
    } catch {
        return { outcome: 'uncertain' };
    }
    const body = await response.json().catch(() => null);
    return classifyVisitCommitResponse(response.status, body, command);
}
