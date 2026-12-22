import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ListedPatient } from '@/lib/agent-incoming';
import type { AgentPatientIdentity } from '@/lib/agent-visit-review';

registerHooks({
    load: (url, context, next) => url.endsWith('.module.css')
        ? { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' } : next(url, context),
});

const deposited = 'RSSMRA80A01F205X', corrected = 'RSSMRA85T10A562S';
const mario = { firstName: 'Mario', lastName: 'Rossi' }, unnamed = { firstName: '', lastName: '' };
const otherCode = 'la visita non si collega: è stata depositata con un altro codice fiscale.';
const chart = (id: string, fields: Partial<ListedPatient> = {}): ListedPatient => ({ id, ...mario, taxCode: '', version: 1, ...fields });
const form = (identity: AgentPatientIdentity, patients: ListedPatient[] = [], text = '', physicianTaxCode?: string, onChange = (_identity: AgentPatientIdentity) => {}) => ({
    id: 'visita', patients, identity, disabled: false, onChange, documentLabel: (name: string) => name,
    review: { proposed: { ...unnamed, taxCode: deposited }, ambulatoryId: 'sede', birthDate: null, physicianTaxCode, pdfIdentities: [], sources: [{ document: null, text }] },
});
const draw = async (...shown: Parameters<typeof form>) => renderToStaticMarkup(createElement((await import('@/app/da-decidere/new-patient')).NewPatient, form(...shown)));
type Control = { children?: ReactNode; maxLength?: number; onChange?(event: { target: { value: string } }): void; onName?(name: typeof unnamed): void };
const controls = (node: ReactNode): ReactElement<Control>[] => Children.toArray(node).flatMap(child => isValidElement<Control>(child) ? [child, ...controls(child.props.children)] : []);

test('invita a scrivere il codice in una scheda solo quando la visita poi si collega', async () => {
    const same = { ...mario, taxCode: deposited };
    assert.match(await draw(same, [chart('senza-codice')]), /Se è la stessa persona, scrivi il codice fiscale nella sua scheda: la visita si collega da sola\./u);
    assert.match(await draw(same, [chart('archiviata', { isArchived: true })]), /Se è la stessa persona, riattiva la scheda e scrivi il suo codice fiscale: la visita si collega da sola\./u);
    for (const [identity, patient] of [
        [same, chart('altro-codice', { taxCode: corrected })],
        [{ ...mario, taxCode: corrected }, chart('senza-codice')],
        [{ ...mario, taxCode: corrected }, chart('codice-corretto', { taxCode: corrected })],
    ] as const) {
        const html = await draw(identity, [patient]);
        assert.ok(html.includes(otherCode), patient.id);
        assert.doesNotMatch(html, /si collega da sola/u);
    }
    assert.doesNotMatch(await draw(same, [chart('senza-codice')], '', deposited), /scrivi il codice fiscale|si collega da sola/u);
});

test('ogni scheda simile si distingue per nascita, anche stimata, e per lettore di schermo', async () => {
    const html = await draw({ ...mario, taxCode: deposited }, [chart('uno', { birthYear: 1950 }), chart('due', { birthYear: 1985 }), chart('tre', { birthDate: new Date('1980-01-01') })]);
    const described = Array.from(html.matchAll(/<(?:a|input type="checkbox")[^>]*aria-describedby="([^"]+)"/gu), ([, id]) => id);
    assert.equal(described.length, 6);
    assert.equal(new Set(described).size, 3);
    const details = described.map(id => new RegExp(`id="${id}"[^>]*>(.*?)</div>`, 'u').exec(html)?.[1]?.replace(/<[^>]+>/gu, ' '));
    for (const [index, birth] of ['anno stimato 1950', 'anno stimato 1985', '01/01/1980'].entries()) {
        assert.match(details[index * 2] ?? '', new RegExp(`Rossi Mario .*${birth}`, 'u'));
    }
});

test('nome e codice si dicono della stessa persona solo quando il nome nei campi corrisponde', async () => {
    const text = 'È qui la figlia Maria Rossi.', claim = 'Il nome corrisponde al codice: verifica che sia il paziente.';
    assert.match(await draw({ ...unnamed, taxCode: deposited }, [], text), />Rossi Maria</u);
    assert.ok(!(await draw({ ...unnamed, taxCode: deposited }, [], text)).includes(claim));
    assert.ok((await draw({ ...mario, taxCode: deposited }, [], text)).includes(claim));
    const mismatch = await draw({ firstName: 'Lucia', lastName: 'Verdi', taxCode: deposited }, [], text);
    assert.ok(!mismatch.includes(claim));
    assert.match(mismatch, /Nome e codice fiscale non coincidono: controlla\./u);
});

test('«È un’altra persona» vale per la scheda vista: se cambia, il medico la ricontrolla', async () => {
    const { namesakeBlock } = await import('@/app/da-decidere/new-patient');
    const declared = { ...mario, taxCode: deposited, namesakes: ['simile:1'] };
    const seen = chart('simile', { birthYear: 1950 }), changed = chart('simile', { birthYear: 1980, version: 2 });
    assert.equal(namesakeBlock([seen], declared), undefined);
    assert.match(await draw(declared, [seen]), /type="checkbox"[^>]*checked=""/u);
    assert.equal(namesakeBlock([changed], declared), 'Controlla le schede con un nome simile.');
    assert.doesNotMatch(await draw(declared, [changed]), /checked=""/u);
});

test('cambiare codice, nome o cognome annulla «È un’altra persona», anche scegliendo un nome letto', async () => {
    const { NewPatient } = await import('@/app/da-decidere/new-patient');
    const declared = { ...mario, taxCode: deposited, namesakes: ['simile:1'] };
    const changes: AgentPatientIdentity[] = [];
    const shown = controls(NewPatient(form(declared, [chart('simile')], '', undefined, identity => { changes.push(identity); })));
    for (const { props } of shown) {
        if (props.maxLength) props.onChange?.({ target: { value: 'Altro' } });
        props.onName?.({ firstName: 'Maria', lastName: 'Rossi' });
    }
    assert.deepEqual(changes, [{ taxCode: 'Altro' }, { firstName: 'Altro' }, { lastName: 'Altro' }, { firstName: 'Maria', lastName: 'Rossi' }]
        .map(fields => ({ ...declared, ...fields, namesakes: undefined })));
});

test('la schermata non nega ciò che non sa riconoscere: tace sul codice e non esclude il nome', async () => {
    const dictated = await draw({ ...unnamed, taxCode: deposited }, [], 'Codice fiscale RSS MRA ottanta A zero uno F due zero cinque X, signor mario rossi.');
    assert.match(dictated, /nato il 01\/01\/80<\/p><p role="status"[^>]*>Nessun nome trovato che corrisponda al codice\.<\/p>/u);
    assert.match(await draw({ ...unnamed, taxCode: deposited }, [], `Codice fiscale ${deposited}.`), /nato il 01\/01\/80<\/p><div[^>]*><blockquote[^>]*>Codice fiscale RSSMRA80A01F205X\.<\/blockquote>/u);
});
