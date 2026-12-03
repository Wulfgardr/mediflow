import type { VisitCommit } from '../visit-commit-contract';
import type { VisitCommitOutcome } from '../visit-commit-client';
import type { VisitDraft } from '../visit-commit-prepare';

export type PreparedVisitCommit = { fingerprint: string; command: VisitCommit };

export function visitDraftFingerprint(draft: VisitDraft): string {
    return JSON.stringify({ ...draft, expectedVersion: undefined });
}

export async function runVisitCommit(draft: VisitDraft, prepared: PreparedVisitCommit | null, io: {
    prepare(draft: VisitDraft): Promise<VisitCommit>;
    send(command: VisitCommit): Promise<VisitCommitOutcome>;
}): Promise<{ outcome: VisitCommitOutcome; prepared: PreparedVisitCommit | null }> {
    const fingerprint = visitDraftFingerprint(draft);
    let command: VisitCommit;
    if (prepared?.fingerprint === fingerprint) command = prepared.command;
    else {
        try {
            command = await io.prepare(draft);
        } catch (error) {
            const changed = error instanceof Error && /cambiato/u.test(error.message);
            return { outcome: changed ? { outcome: 'conflict' } : { outcome: 'rejected', status: 0, code: 'VISIT_PREPARE_FAILED' }, prepared: null };
        }
    }
    const outcome = await io.send(command);
    const keep = outcome.outcome === 'uncertain' || outcome.outcome === 'committed';
    return { outcome, prepared: keep ? { fingerprint, command } : null };
}
