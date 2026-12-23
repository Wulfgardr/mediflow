import assert from 'node:assert/strict';
import test from 'node:test';

import {
    clinicalRichTextToPlainText,
    compactClinicalRichText,
    sanitizeClinicalRichTextHtml,
    stripMarkdownMarks,
} from './clinical-rich-text.ts';

test('sanitizeClinicalRichTextHtml keeps the supported subset and strips unsafe payloads', () => {
    const input = '<div><strong onclick="alert(1)">Piano</strong><script>alert(1)</script><img src=x onerror=1 /><ul><li>Terapia</li></ul></div>';
    const result = sanitizeClinicalRichTextHtml(input);

    assert.equal(result, '<p><strong>Piano</strong><ul><li>Terapia</li></ul></p>');
});

test('sanitizeClinicalRichTextHtml neutralizes slash-separated tag bypasses', () => {
    // Browsers treat `/` as a tag-name/attribute separator, so these must not survive.
    assert.equal(sanitizeClinicalRichTextHtml('<img/src=x onerror=alert(1)>'), '');
    assert.equal(sanitizeClinicalRichTextHtml('<svg/onload=alert(1)>'), '');
    assert.equal(
        sanitizeClinicalRichTextHtml('<p>ok</p><img/src=x onerror=alert(1)>'),
        '<p>ok</p>',
    );
});

test('sanitizeClinicalRichTextHtml escapes unterminated and stray tag-like input', () => {
    // An unterminated tag cannot be matched by the tag regex; its `<` must be escaped.
    assert.equal(
        sanitizeClinicalRichTextHtml('<img src=x onerror=alert(1)'),
        '&lt;img src=x onerror=alert(1)',
    );
    assert.equal(sanitizeClinicalRichTextHtml('a < b'), 'a &lt; b');
    assert.equal(sanitizeClinicalRichTextHtml('<p>PA <140 mmHg</p><p>SpO2 >92%</p>'), '<p>PA &lt;140 mmHg</p><p>SpO2 >92%</p>');
    assert.equal(sanitizeClinicalRichTextHtml('10 µg se <12 anni, 30 µg se >=12 anni'), '10 µg se &lt;12 anni, 30 µg se >=12 anni');
    assert.equal(sanitizeClinicalRichTextHtml('<1img src=x onerror=alert(1)></2p>'), '&lt;1img src=x onerror=alert(1)>&lt;/2p>');
});

test('sanitizeClinicalRichTextHtml preserves the allowed subset unchanged', () => {
    assert.equal(
        sanitizeClinicalRichTextHtml('<p><strong>A</strong><br><ul><li>B</li></ul></p>'),
        '<p><strong>A</strong><br><ul><li>B</li></ul></p>',
    );
});

test('clinicalRichTextToPlainText renders readable text for headings and bullets', () => {
    const input = '<h2>SOAP</h2><p>Stabile</p><ul><li>Controllo tra 7 giorni</li><li>Ematochimici</li></ul>';
    const result = clinicalRichTextToPlainText(input);

    assert.equal(result, 'SOAP\nStabile\n- Controllo tra 7 giorni\n- Ematochimici');
});

test('compactClinicalRichText truncates sanitized content', () => {
    const input = '<p>Visita di controllo con andamento clinico stabile e follow-up pianificato.</p>';
    const result = compactClinicalRichText(input, 32);

    assert.equal(result, 'Visita di controllo con andamen...');
});

test('stripMarkdownMarks keeps the words of a Markdown entry for one-line previews', () => {
    assert.equal(
        stripMarkdownMarks('Prosa con **enfasi** e `SC00`.\n## Valutazione\nControllo.\n- punto uno\n*corsivo*, snake_case_name e 2*3*4'),
        'Prosa con enfasi e SC00.\nValutazione\nControllo.\npunto uno\ncorsivo, snake_case_name e 2*3*4',
    );
});

test('compact previews preserve comparisons and literal angle brackets in plain text', () => {
    for (const plain of ['A < 5 e B > 8', 'A <valore> B', 'A <5 e B >8']) {
        assert.equal(compactClinicalRichText(plain), plain);
    }
    assert.equal(compactClinicalRichText('<p>A &lt; 5 e B &gt; 8</p>'), 'A < 5 e B > 8');
});
