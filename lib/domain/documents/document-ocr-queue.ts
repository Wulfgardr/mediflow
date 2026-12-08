export const DOCUMENT_OCR_QUEUE_STATES = [
    'pending',
    'processing',
    'ocr_done',
    'ocr_failed',
    'manual_review',
] as const;

export type DocumentOcrQueueState = (typeof DOCUMENT_OCR_QUEUE_STATES)[number];

export const DOCUMENT_OCR_QUEUE_REASONS = [
    'text_layer_absent',
    'text_too_short',
    'image_or_scan',
    'corrupted_pdf',
    'password_protected',
    'parser_failed',
    'resource_limit',
    /* WUL-194 W5 S1, paired client upload entering the OCR queue. */
    'paired_upload',
] as const;

export type HostDocumentOcrQueueReason = (typeof DOCUMENT_OCR_QUEUE_REASONS)[number];

export type DocumentOcrQueueReason = Exclude<
    HostDocumentOcrQueueReason,
    'parser_failed' | 'resource_limit'
>;

export const DOCUMENT_OCR_QUEUE_STATE_LABELS_IT: Record<DocumentOcrQueueState, string> = {
    pending: 'in attesa',
    processing: 'in elaborazione',
    ocr_done: 'OCR completato',
    ocr_failed: 'OCR fallito',
    manual_review: 'revisione manuale',
};

export const DOCUMENT_OCR_QUEUE_REASON_LABELS_IT: Record<HostDocumentOcrQueueReason, string> = {
    text_layer_absent: 'testo assente',
    text_too_short: 'testo insufficiente',
    image_or_scan: 'immagine/scansione',
    corrupted_pdf: 'PDF corrotto',
    password_protected: 'PDF protetto da password',
    parser_failed: 'ispezione PDF fallita',
    resource_limit: 'limite locale PDF superato',
    paired_upload: 'caricato da client di rete',
};

export function isDocumentOcrQueueState(value: unknown): value is DocumentOcrQueueState {
    return typeof value === 'string' && (DOCUMENT_OCR_QUEUE_STATES as readonly string[]).includes(value);
}

export function isDocumentOcrQueueReason(value: unknown): value is HostDocumentOcrQueueReason {
    return typeof value === 'string' && (DOCUMENT_OCR_QUEUE_REASONS as readonly string[]).includes(value);
}

export function describeDocumentOcrQueueEntry(state: string, reason?: string | null): string {
    const stateLabel = isDocumentOcrQueueState(state) ? DOCUMENT_OCR_QUEUE_STATE_LABELS_IT[state] : state;
    const reasonLabel = isDocumentOcrQueueReason(reason) ? DOCUMENT_OCR_QUEUE_REASON_LABELS_IT[reason] : reason;
    return reasonLabel ? `${stateLabel} · ${reasonLabel}` : stateLabel;
}

const DOCUMENT_OCR_QUEUE_TRANSITIONS: Record<DocumentOcrQueueState, readonly DocumentOcrQueueState[]> = {
    pending: ['processing', 'manual_review'],
    processing: ['ocr_done', 'ocr_failed'],
    ocr_done: [],
    ocr_failed: ['processing', 'manual_review'],
    manual_review: ['processing'],
};

export function canTransitionDocumentOcrQueueState(from: DocumentOcrQueueState, to: DocumentOcrQueueState): boolean {
    if (from === to) return true;
    return DOCUMENT_OCR_QUEUE_TRANSITIONS[from].includes(to);
}
