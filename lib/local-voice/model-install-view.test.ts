import test from 'node:test';
import assert from 'node:assert/strict';
import { localVoiceModelView } from './model-install-view.ts';

const plan = { status: 'missing', total: 574_926_293, source: 'huggingface.co' };

test('without the launcher or without a plan nothing is shown', () => {
    assert.equal(localVoiceModelView(null), null);
    assert.equal(localVoiceModelView({ phase: 'unavailable', received: 0, total: 0, reason: 'launcher' }), null);
    assert.equal(localVoiceModelView({ phase: 'idle', received: 0, total: 0, reason: null }), null);
});

test('a missing model offers size and source before the download', () => {
    assert.deepEqual(localVoiceModelView({ phase: 'idle', received: 0, total: 0, reason: null, plan }),
        { kind: 'offer', outcome: null, plan: 'Il modello pesa 575 MB e si scarica da huggingface.co.', action: 'Installa il modello' });
});

test('a running download shows its progress', () => {
    assert.deepEqual(localVoiceModelView({ phase: 'running', received: 287_463_147, total: 574_926_293, reason: null, plan }),
        { kind: 'running', status: 'Installazione del modello: 50%', received: 287_463_147, total: 574_926_293 });
    assert.equal(localVoiceModelView({ phase: 'running', received: 0, total: 0, reason: null })?.kind, 'running');
});

test('cancel and failure offer a retry with the reason', () => {
    assert.deepEqual(localVoiceModelView({ phase: 'cancelled', received: 0, total: 0, reason: null, plan }),
        { kind: 'offer', outcome: 'Installazione annullata.', plan: 'Il modello pesa 575 MB e si scarica da huggingface.co.', action: 'Riprova' });
    const failed = localVoiceModelView({ phase: 'failed', received: 0, total: 0, reason: 'hash-mismatch', plan });
    assert.equal(failed?.kind === 'offer' && failed.outcome, 'Installazione non riuscita: i file ricevuti non corrispondono a quelli attesi.');
    const unknown = localVoiceModelView({ phase: 'failed', received: 0, total: 0, reason: 'altro', plan });
    assert.equal(unknown?.kind === 'offer' && unknown.outcome, 'Installazione non riuscita: errore imprevisto.');
});

test('an installed model reads as done', () => {
    assert.deepEqual(localVoiceModelView({ phase: 'idle', received: 0, total: 0, reason: null, plan: { ...plan, status: 'ready' } }),
        { kind: 'done', status: 'Modello della voce installato.' });
    assert.equal(localVoiceModelView({ phase: 'done', received: 1, total: 1, reason: null })?.kind, 'done');
});

test('a missing or altered program asks to reinstall MediFlow', () => {
    assert.deepEqual(localVoiceModelView({ phase: 'unavailable', received: 0, total: 0, reason: 'program' }),
        { kind: 'program', status: 'Il programma della voce manca o non corrisponde: reinstalla MediFlow.' });
});
