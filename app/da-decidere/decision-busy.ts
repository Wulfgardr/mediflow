export function decisionBusy(storeBusy: boolean, feedback: { phase: 'saving' | 'committed' } | null) {
    return storeBusy || feedback?.phase === 'saving';
}
