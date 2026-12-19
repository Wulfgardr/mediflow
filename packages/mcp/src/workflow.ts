const desktop = {
    read: ['show_result', 'Mostra solo il risultato richiesto. La scheda resta invariata.'],
    empty: ['report_empty', 'Nessuna voce nella selezione letta. Controlla la selezione prima di ripetere la richiesta.'],
    partial: ['check_source', 'La lettura è parziale. Controlla la fonte in MediFlow.'],
    navigate: ['continue_in_mediflow', 'Scegli il paziente in MediFlow.'],
    awaiting_web_consent: ['authorize_preview', 'Incolla il codice in «Collega questa chat» sotto la trascrizione o nel menu Azioni della scheda. Controlla l’anteprima prima di autorizzare.'],
    refined: ['review_draft', 'Controlla la bozza prima di depositarla.'],
    deposited: ['review_in_mediflow', 'Apri Da decidere in MediFlow. La proposta resta in attesa. La scheda cambia solo dopo la tua conferma.'],
    unavailable: ['check_request', 'Controlla lo stato della richiesta in MediFlow.'],
} as const;
const steps = {
    ready: ['choose_operation', 'Scegli una funzione tra quelle disponibili.'],
    preview: ['review_proposal', 'Rivedi la proposta. La scheda resta invariata.'],
    confirm: ['confirm_in_mediflow', 'Apri MediFlow per confermare o rifiutare la modifica.'],
    pending: ['approve_pairing', 'In Impostazioni → Assistenti collegati confronta il codice nelle richieste di abbinamento. Approva solo la richiesta della tua app.'],
    registered: ['retrieve_mandate', 'Sblocca MediFlow e recupera le autorizzazioni per questa sessione.'],
    approved: ['prepare_visit', 'Controlla la visita e prepara le proposte da depositare.'],
    identity_pending: ['confirm_identity', 'Controlla il codice fiscale della persona prima di procedere con la visita.'],
    sources: ['review_sources', 'Verifica i documenti e le fonti della visita prima di preparare il dossier.'],
    corrected: ['review_draft', 'Correzione salvata. Rivedi il testo e prepara di nuovo il dossier.'],
    verified: ['deposit_visit', 'Dossier verificato. Controlla la visita prima del deposito in MediFlow.'],
    waiting: ['wait_for_review', 'Apri «Da decidere» in MediFlow e completa la revisione prima di leggere l’esito.'],
    applied: ['show_result', 'MediFlow ha confermato l’applicazione.'],
    not_applied: ['show_result', 'La proposta non è stata applicata.'],
    host_unbound: ['connect_host', 'Apri e sblocca MediFlow. Verifica il collegamento a questo agente.'],
    timeout: ['check_request', 'MediFlow non ha risposto in tempo. Verifica lo stato della richiesta prima di riprovare.'],
    cancelled: ['check_request', 'Richiesta annullata. Verifica lo stato in MediFlow prima di riprovare.'],
    protocol_invalid: ['connect_host', 'Risposta non valida. Riapri il collegamento a MediFlow prima di riprovare.'],
    denied: ['check_request', 'Verifica la richiesta e le autorizzazioni in MediFlow prima di riprovare.'],
    interrupted: ['check_deposit', 'Controlla il deposito prima di riprendere la stessa visita.'],
} as const;

export type DesktopStep = keyof typeof desktop;
export type WorkflowStep = keyof typeof steps | DesktopStep;
type LocalChannel = 'headless' | 'visit_agent';
export type WorkflowChannel = LocalChannel | 'desktop_chat';

function metadata(channel: WorkflowChannel, state: WorkflowStep, [next, hint]: readonly [string, string]) {
    return { _meta: { 'mediflow/workflow': { version: 1, channel, state, next, hint } } };
}

const inDesktop = (state: WorkflowStep): state is DesktopStep => Object.hasOwn(desktop, state);
export const desktopWorkflow = (state: DesktopStep) => metadata('desktop_chat', state, desktop[state]);
export const workflow = (channel: LocalChannel, state: WorkflowStep) => metadata(channel, state, inDesktop(state) ? desktop[state] : steps[state]);
export function workflowText(channel: LocalChannel, state: WorkflowStep, text: string) {
    const meta = workflow(channel, state);
    return { ...meta, content: [
        { type: 'text' as const, text },
        { type: 'text' as const, text: meta._meta['mediflow/workflow'].hint },
    ] };
}
