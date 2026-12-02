import assert from 'node:assert/strict';
import test from 'node:test';
import {
    RAW_ERROR_MESSAGE_RATCHET,
    compareWithRatchet,
    countRawErrorMessages,
    countRepository,
} from './check-raw-error-message.mjs';

test('un modulo nuovo che mostra il testo di un errore intercettato viene contato', () => {
    const source = `export function Probe({ setError, showToast }) {
    const save = async () => {
        try { await write(); }
        catch (submitError) { setError(submitError instanceof Error ? submitError.message : 'Non salvato.'); }
    };
    const remove = async () => {
        try { await write(); }
        catch (error) { showToast({ description: (error as Error).message }); }
    };
    const load = () => read().catch(failure => setError(failure.message));
    return null;
}`;
    assert.equal(countRawErrorMessages(source), 3);
    const problems = compareWithRatchet({ 'components/probe.tsx': 3 }, {});
    assert.equal(problems.length, 1);
    assert.match(problems[0], /components\/probe\.tsx: 3 occorrenze fuori dal ratchet/u);
    assert.match(problems[0], /writeFailureMessage/u);
});

test('un errore tipizzato, un confronto e un log non sono testo mostrato', () => {
    const source = `export function Probe({ setError }) {
    const save = async () => {
        try { await write(); }
        catch (error) {
            console.error('write failed', error.message);
            if (error.message === 'denied') return;
            if (error instanceof DossierAbortedError) return setError(error.message);
            setError(error instanceof DossierStaleError || error instanceof DossierAbortedError ? error.message : 'Non salvato.');
            setError(writeFailureMessage(error, 'Non salvato.'));
        }
    };
    return null;
}`;
    assert.equal(countRawErrorMessages(source), 0);
});

test('il ratchet segnala un conteggio cresciuto e uno da abbassare', () => {
    const ratchet = { 'components/a.tsx': 1, 'components/b.tsx': 2 };
    const problems = compareWithRatchet({ 'components/a.tsx': 2, 'components/b.tsx': 1 }, ratchet);
    assert.equal(problems.length, 2);
    assert.match(problems[0], /a\.tsx: 2 occorrenze, il ratchet ne ammette 1/u);
    assert.match(problems[1], /b\.tsx: 1 occorrenze, il ratchet ne elenca 2/u);
});

test('il repository coincide con il ratchet', () => {
    assert.deepEqual(compareWithRatchet(countRepository(), RAW_ERROR_MESSAGE_RATCHET), []);
});

test('i moduli corretti per WUL-1013 restano fuori dal ratchet', () => {
    for (const file of [
        'components/prosthetic-prescription-manager.tsx',
        'components/service-prescription-manager.tsx',
        'components/siss-handoff-diary.tsx',
        'app/patients/[id]/edit/page.tsx',
    ]) assert.equal(file in RAW_ERROR_MESSAGE_RATCHET, false, file);
});
