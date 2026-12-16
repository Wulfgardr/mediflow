import assert from 'node:assert/strict';
import test from 'node:test';
import { clinicalRichTextToPlainText } from '@/lib/clinical-rich-text';
import { seedDraft } from './seed';

test('the opening seed carries every typed character exactly once', () => {
    for (const typed of ['V', 'Visita', 'è', 'Pressione 130/80 & polso <90>', 'Riga uno\nRiga due']) {
        const draft = seedDraft(typed);
        assert.equal(draft.editState, 'dirty');
        assert.equal(clinicalRichTextToPlainText(draft.content).replace(/\s+/g, ' ').trim(), typed.replace(/\s+/g, ' '));
    }
    assert.deepEqual(seedDraft('   '), { content: '', editState: 'pristine' });
});
