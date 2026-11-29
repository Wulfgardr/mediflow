import type { LocalVoiceModelState } from './model-install.mjs';

const REASONS: Record<string, string> = {
    unreachable: 'il server non risponde',
    interrupted: 'il collegamento si è interrotto',
    refused: 'il server ha rifiutato la richiesta',
    write: 'non si può scrivere nella cartella del modello',
    'hash-mismatch': 'i file ricevuti non corrispondono a quelli attesi',
    'network-disabled': 'le uscite di rete sono disattivate',
};

export type LocalVoiceModelView =
    | { kind: 'program', status: string }
    | { kind: 'running', status: string, received: number, total: number }
    | { kind: 'done', status: string }
    | { kind: 'offer', outcome: string | null, plan: string, action: string };

const megabytes = (bytes: number) => `${Math.max(1, Math.round(bytes / 1_000_000))} MB`;

export function localVoiceModelJustInstalled(previous: LocalVoiceModelState | null, next: LocalVoiceModelState | null): boolean {
    return previous?.phase === 'running' && next?.phase === 'done';
}

export function localVoiceModelView(state: LocalVoiceModelState | null, { repair = false }: { repair?: boolean } = {}): LocalVoiceModelView | null {
    if (state?.phase === 'unavailable' && state.reason === 'program') return { kind: 'program', status: 'La registrazione della visita non è disponibile: reinstalla MediFlow.' };
    if (!state || state.phase === 'unavailable') return null;
    if (state.phase === 'running') {
        const percent = state.total ? Math.floor((state.received / state.total) * 100) : 0;
        return { kind: 'running', status: `Installazione del modello: ${percent}%`, received: state.received, total: state.total || 1 };
    }
    if (state.phase === 'done' || (state.plan?.status === 'ready' && !repair)) return { kind: 'done', status: 'Modello della voce installato.' };
    if (!state.plan) return null;
    const outcome = state.phase === 'failed' ? `Installazione non riuscita: ${REASONS[state.reason ?? ''] ?? 'errore imprevisto'}.`
        : state.phase === 'cancelled' ? 'Installazione annullata.' : null;
    return { kind: 'offer', outcome, plan: `Il modello pesa ${megabytes(state.plan.total)} e si scarica da ${state.plan.source}.`,
        action: outcome ? 'Riprova' : 'Installa il modello' };
}
