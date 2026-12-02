import assert from 'node:assert/strict';
import test from 'node:test';
import fc from 'fast-check';
import React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ReactMarkdown from 'react-markdown';
import { isPlainMarkdownParagraph } from '../lib/clinical-rich-text.ts';

const SEED = process.env.MEDIFLOW_PROPERTY_SEED === 'random' ? Date.now() : Number(process.env.MEDIFLOW_PROPERTY_SEED ?? 2026120207);
const NUM_RUNS = Number(process.env.MEDIFLOW_PROPERTY_NUM_RUNS ?? 400);

const markdown = (value: string) => renderToStaticMarkup(React.createElement(ReactMarkdown, null, value));
const paragraph = (value: string) => renderToStaticMarkup(React.createElement('p', null, value));

const ALPHABET = [...'aAèÉz09 .,;:\'"()?%/-*_#>`~[]!<&\\+=|\n\t12345)'];
const clinicalText = fc.array(fc.constantFrom(...ALPHABET), { maxLength: 40 }).map(chars => chars.join(''));

test('un testo accettato come paragrafo semplice produce lo stesso HTML di react-markdown', () => {
    fc.assert(fc.property(clinicalText, value => {
        if (isPlainMarkdownParagraph(value)) assert.equal(paragraph(value), markdown(value));
    }), { seed: SEED, numRuns: NUM_RUNS });
});

test('i testi clinici comuni senza sintassi Markdown restano paragrafi semplici', () => {
    for (const value of ['Contenuto clinico sintetico con lunghezza stabile per la baseline.', 'Pressione 130/80, FC 72 (riposo).', 'Controllo: glicemia 1.5 g/L?']) {
        assert.equal(isPlainMarkdownParagraph(value), true, value);
        assert.equal(paragraph(value), markdown(value));
    }
});

test('la sintassi Markdown passa sempre da react-markdown', () => {
    for (const value of ['1. Primo punto', '3) Terzo', '- voce', '**forte**', '# Titolo', 'riga\naltra', ' rientro', 'fine ', 'a  b', '&amp;', '<b>x</b>', '', '[nota]: /x', '`codice`', '> citazione']) {
        assert.equal(isPlainMarkdownParagraph(value), false, JSON.stringify(value));
    }
});
