import test from 'node:test';
import assert from 'node:assert/strict';
import {
    DOCUMENT_OCR_QUEUE_REASON_LABELS_IT,
    DOCUMENT_OCR_QUEUE_STATE_LABELS_IT,
    canTransitionDocumentOcrQueueState,
    describeDocumentOcrQueueEntry,
    isDocumentOcrQueueReason,
    isDocumentOcrQueueState,
} from './document-ocr-queue';

test('Italian UI vocabulary matches the agreed queue labels', () => {
    assert.equal(DOCUMENT_OCR_QUEUE_STATE_LABELS_IT.pending, 'in attesa');
    assert.equal(DOCUMENT_OCR_QUEUE_STATE_LABELS_IT.processing, 'in elaborazione');
    assert.equal(DOCUMENT_OCR_QUEUE_STATE_LABELS_IT.ocr_failed, 'OCR fallito');
    assert.equal(DOCUMENT_OCR_QUEUE_STATE_LABELS_IT.manual_review, 'revisione manuale');
    assert.equal(
        describeDocumentOcrQueueEntry('pending', 'text_layer_absent'),
        `in attesa · ${DOCUMENT_OCR_QUEUE_REASON_LABELS_IT.text_layer_absent}`,
    );
    assert.equal(describeDocumentOcrQueueEntry('processing'), 'in elaborazione');
});

test('queue state machine allows only the minimal operational transitions', () => {
    assert.equal(canTransitionDocumentOcrQueueState('pending', 'processing'), true);
    assert.equal(canTransitionDocumentOcrQueueState('pending', 'manual_review'), true);
    assert.equal(canTransitionDocumentOcrQueueState('processing', 'ocr_done'), true);
    assert.equal(canTransitionDocumentOcrQueueState('processing', 'ocr_failed'), true);
    assert.equal(canTransitionDocumentOcrQueueState('ocr_failed', 'processing'), true);
    assert.equal(canTransitionDocumentOcrQueueState('ocr_failed', 'manual_review'), true);
    assert.equal(canTransitionDocumentOcrQueueState('manual_review', 'processing'), true);
    // Idempotent re-set of the same state is allowed.
    assert.equal(canTransitionDocumentOcrQueueState('processing', 'processing'), true);
    // ocr_done is terminal; no shortcut from pending to done.
    assert.equal(canTransitionDocumentOcrQueueState('ocr_done', 'processing'), false);
    assert.equal(canTransitionDocumentOcrQueueState('pending', 'ocr_done'), false);
});

test('state and reason guards accept enum values only', () => {
    assert.equal(isDocumentOcrQueueState('manual_review'), true);
    assert.equal(isDocumentOcrQueueState('done'), false);
    assert.equal(isDocumentOcrQueueReason('image_or_scan'), true);
    assert.equal(isDocumentOcrQueueReason('unreadable'), false);
});
