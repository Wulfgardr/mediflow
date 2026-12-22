import { formatCountLabel } from '../../format-count';

export type ReviewQueueQualityLevel = 'green' | 'yellow' | 'red';

export type ReviewQueueRowId = 'evidence' | 'archive';

export type ReviewQueueRowState =
    | 'da-rivedere'
    | 'bloccato'
    | 'serve-testo'
    | 'pronto-da-applicare'
    | 'gia-applicato'
    | 'disponibile'
    | 'vuoto';

export interface PatientReviewQueueRow {
    id: ReviewQueueRowId;
    panelLabel: string;
    state: ReviewQueueRowState;
    stateLabel: string;
    detail: string;
    /* Visible WHY when the system refuses to write anything by itself. */
    blockedReason?: string;
    /* Anchor of the existing panel; undefined when the panel is not rendered. */
    anchor?: string;
    actionLabel: string;
}

export interface PatientReviewQueueSummary {
    rows: PatientReviewQueueRow[];
    /* Rows that ask the clinician for an action right now. */
    attentionCount: number;
}

export interface ReviewQueueEvidenceItem {
    qualityLevel?: ReviewQueueQualityLevel;
    appliedDiagnosesCount: number;
}

export interface PatientReviewQueueInput {
    evidence: ReviewQueueEvidenceItem[];
    archive: {
        attachmentsCount: number;
        missingTextCount: number;
    };
}

export const REVIEW_QUEUE_STATE_LABELS: Record<ReviewQueueRowState, string> = {
    'da-rivedere': 'Da rivedere',
    'bloccato': 'Bloccato',
    'serve-testo': 'Serve testo',
    'pronto-da-applicare': 'Pronto da applicare',
    'gia-applicato': 'Già applicato',
    'disponibile': 'Disponibile',
    'vuoto': 'Niente in coda',
};

const ATTENTION_STATES: ReadonlySet<ReviewQueueRowState> = new Set([
    'da-rivedere',
    'bloccato',
    'serve-testo',
    'pronto-da-applicare',
]);

const OPEN_PANEL_LABEL = 'Apri pannello';
const PANEL_UNAVAILABLE_LABEL = 'Pannello non visibile';
const DOCUMENTS_PANEL_ANCHOR = '#documenti';

function row(
    id: ReviewQueueRowId,
    panelLabel: string,
    state: ReviewQueueRowState,
    detail: string,
    options: { anchor?: string; blockedReason?: string } = {},
): PatientReviewQueueRow {
    return {
        id,
        panelLabel,
        state,
        stateLabel: REVIEW_QUEUE_STATE_LABELS[state],
        detail,
        blockedReason: options.blockedReason,
        anchor: options.anchor,
        actionLabel: options.anchor ? OPEN_PANEL_LABEL : PANEL_UNAVAILABLE_LABEL,
    };
}

function buildEvidenceRow(evidence: ReviewQueueEvidenceItem[]): PatientReviewQueueRow {
    const anchor = DOCUMENTS_PANEL_ANCHOR;
    const total = evidence.length;

    if (total === 0) {
        return row(
            'evidence',
            'Evidenze documentali',
            'vuoto',
            'Nessun referto analizzato: i nuovi documenti compariranno qui.',
            { anchor },
        );
    }

    const criticalCount = evidence.filter((item) => item.qualityLevel === 'red').length;
    const toReviewCount = evidence.filter((item) => item.qualityLevel !== 'green').length;
    const appliedDiagnoses = evidence.reduce((sum, item) => sum + item.appliedDiagnosesCount, 0);

    if (toReviewCount > 0) {
        const criticalNote = criticalCount > 0 ? ` (${criticalCount} con qualità critica)` : '';
        return row(
            'evidence',
            'Evidenze documentali',
            'da-rivedere',
            `${formatCountLabel(toReviewCount, 'referto', 'referti')} su ${total} ancora in revisione${criticalNote}.`,
            { anchor },
        );
    }

    if (appliedDiagnoses > 0) {
        return row(
            'evidence',
            'Evidenze documentali',
            'gia-applicato',
            `${formatCountLabel(total, 'referto verificato', 'referti verificati')} · ${formatCountLabel(appliedDiagnoses, 'diagnosi già applicata', 'diagnosi già applicate')} alla scheda.`,
            { anchor },
        );
    }

    return row(
        'evidence',
        'Evidenze documentali',
        'disponibile',
        `${formatCountLabel(total, 'referto verificato', 'referti verificati')}, nessuna revisione in sospeso.`,
        { anchor },
    );
}

function buildArchiveRow(input: PatientReviewQueueInput['archive']): PatientReviewQueueRow {
    const anchor = DOCUMENTS_PANEL_ANCHOR;

    if (input.attachmentsCount === 0) {
        return row(
            'archive',
            'Archivio documenti',
            'vuoto',
            'Nessun allegato in archivio per questo paziente.',
            { anchor },
        );
    }

    if (input.missingTextCount > 0) {
        return row(
            'archive',
            'Archivio documenti',
            'serve-testo',
            `${formatCountLabel(input.missingTextCount, 'allegato', 'allegati')} su ${input.attachmentsCount} senza testo estratto: estrazione locale o revisione manuale da completare.`,
            { anchor },
        );
    }

    return row(
        'archive',
        'Archivio documenti',
        'disponibile',
        `${formatCountLabel(input.attachmentsCount, 'allegato', 'allegati')} con testo disponibile per revisione e analisi.`,
        { anchor },
    );
}

export function buildPatientReviewQueueSummary(input: PatientReviewQueueInput): PatientReviewQueueSummary {
    const rows = [
        buildEvidenceRow(input.evidence),
        buildArchiveRow(input.archive),
    ];

    return {
        rows,
        attentionCount: rows.filter((item) => ATTENTION_STATES.has(item.state)).length,
    };
}
