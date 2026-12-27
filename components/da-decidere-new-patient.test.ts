import { demoIdentifier } from '../lib/fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { Children, createElement, isValidElement, type ReactElement, type ReactNode } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import type { ListedPatient } from '@/lib/agent-incoming';
import type { AgentPatientIdentity, AgentRecipientChoice, AgentVisitRecipient } from '@/lib/agent-visit-review';

registerHooks({
    load: (url, context, next) => url.endsWith('.module.css')
        ? { format: 'commonjs', shortCircuit: true, source: 'module.exports = {};' } : next(url, context),
});

const deposited = demoIdentifier(7), corrected = demoIdentifier(11);
const xdemo = { firstName: 'Xdemo', lastName: 'Zcase' }, unnamed = { firstName: '', lastName: '' };
const otherCode = 'la visita non si collega: è stata depositata con un altro codice fiscale.';
const chart = (id: string, fields: Partial<ListedPatient> = {}): ListedPatient => ({ id, ...xdemo, taxCode: '', version: 1, ...fields });
const form = (identity: AgentPatientIdentity, patients: ListedPatient[] = [], text = '', physicianTaxCode?: string, onChange = (_identity: AgentPatientIdentity) => {}) => ({
    id: 'visita', patients, identity, blocked: false, disabled: false, onChange, documentLabel: (name: string) => name,
    review: { proposed: { ...unnamed, taxCode: deposited }, ambulatoryId: 'sede', birthDate: null, physicianTaxCode, pdfIdentities: [], sources: [{ document: null, text }] },
});
const draw = async (...shown: Parameters<typeof form>) => renderToStaticMarkup(createElement((await import('@/app/da-decidere/new-patient')).NewPatient, form(...shown)));
type Control = { children?: ReactNode; maxLength?: number; onChange?(event: { target: { value: string } }): void; onName?(name: typeof unnamed): void; onClick?(): void };
const controls = (node: ReactNode): ReactElement<Control>[] => Children.toArray(node).flatMap(child => isValidElement<Control>(child) ? [child, ...controls(child.props.children)] : []);

test('invita a scrivere il codice in una scheda solo quando la visita poi si collega', async () => {
    const same = { ...xdemo, taxCode: deposited };
    assert.match(await draw(same, [chart('senza-codice')]), /Se è la stessa persona, scrivi il codice fiscale nella sua scheda: la visita si collega da sola\./u);
    assert.match(await draw(same, [chart('archiviata', { isArchived: true })]), /Se è la stessa persona, riattiva la scheda e scrivi il suo codice fiscale: la visita si collega da sola\./u);
    for (const [identity, patient] of [
        [same, chart('altro-codice', { taxCode: corrected })],
        [{ ...xdemo, taxCode: corrected }, chart('senza-codice')],
        [{ ...xdemo, taxCode: corrected }, chart('codice-corretto', { taxCode: corrected })],
    ] as const) {
        const html = await draw(identity, [patient]);
        assert.ok(html.includes(otherCode), patient.id);
        assert.doesNotMatch(html, /si collega da sola/u);
    }
    assert.doesNotMatch(await draw(same, [chart('senza-codice')], '', deposited), /scrivi il codice fiscale|si collega da sola/u);
});

test('ogni scheda simile si distingue per nascita, anche stimata, e per lettore di schermo', async () => {
    const html = await draw({ ...xdemo, taxCode: deposited }, [chart('uno', { birthYear: 1950 }), chart('due', { birthYear: 1985 }), chart('tre', { birthDate: new Date('1980-01-01') })]);
    const described = Array.from(html.matchAll(/<(?:a|input type="checkbox")[^>]*aria-describedby="([^"]+)"/gu), ([, id]) => id);
    assert.equal(described.length, 6);
    assert.equal(new Set(described).size, 3);
    const details = described.map(id => new RegExp(`id="${id}"[^>]*>(.*?)</div>`, 'u').exec(html)?.[1]?.replace(/<[^>]+>/gu, ' '));
    for (const [index, birth] of ['anno stimato 1950', 'anno stimato 1985', '01/01/1980'].entries()) {
        assert.match(details[index * 2] ?? '', new RegExp(`Zcase Xdemo .*${birth}`, 'u'));
    }
});

test('nome e codice si dicono della stessa persona solo quando il nome nei campi corrisponde', async () => {
    const text = 'È qui la figlia Xdema Zcase.', claim = 'Il nome corrisponde al codice: verifica che sia il paziente.';
    assert.match(await draw({ ...unnamed, taxCode: deposited }, [], text), />Zcase Xdema</u);
    assert.ok(!(await draw({ ...unnamed, taxCode: deposited }, [], text)).includes(claim));
    assert.ok((await draw({ ...xdemo, taxCode: deposited }, [], text)).includes(claim));
    const mismatch = await draw({ firstName: 'Xdata', lastName: 'Casoy', taxCode: deposited }, [], text);
    assert.ok(!mismatch.includes(claim));
    assert.match(mismatch, /Nome e codice fiscale non coincidono: controlla\./u);
});

test('«È un’altra persona» vale per la scheda vista: se cambia, il medico la ricontrolla', async () => {
    const { namesakeBlock } = await import('@/app/da-decidere/new-patient');
    const declared = { ...xdemo, taxCode: deposited, namesakes: ['simile:1'] };
    const seen = chart('simile', { birthYear: 1950 }), changed = chart('simile', { birthYear: 1980, version: 2 });
    assert.equal(namesakeBlock([seen], declared), undefined);
    assert.match(await draw(declared, [seen]), /type="checkbox"[^>]*checked=""/u);
    assert.equal(namesakeBlock([changed], declared), 'Controlla le schede con un nome simile.');
    assert.doesNotMatch(await draw(declared, [changed]), /checked=""/u);
});

test('cambiare codice, nome o cognome annulla «È un’altra persona», anche scegliendo un nome letto', async () => {
    const { NewPatient } = await import('@/app/da-decidere/new-patient');
    const declared = { ...xdemo, taxCode: deposited, namesakes: ['simile:1'] };
    const changes: AgentPatientIdentity[] = [];
    const shown = controls(NewPatient(form(declared, [chart('simile')], '', undefined, identity => { changes.push(identity); })));
    for (const { props } of shown) {
        if (props.maxLength) props.onChange?.({ target: { value: 'Altro' } });
        props.onName?.({ firstName: 'Xdema', lastName: 'Zcase' });
    }
    assert.deepEqual(changes, [{ taxCode: 'Altro' }, { firstName: 'Altro' }, { lastName: 'Altro' }, { firstName: 'Xdema', lastName: 'Zcase' }]
        .map(fields => ({ ...declared, ...fields, namesakes: undefined })));
});

test('la schermata non nega ciò che non sa riconoscere: tace sul codice e non esclude il nome', async () => {
    const digits = ['zero', 'uno', 'due', 'tre', 'quattro', 'cinque', 'sei', 'sette', 'otto', 'nove'];
    const ending = [...deposited.slice(8)].map(c => digits[Number(c)] ?? c);
    const dictation = [deposited.slice(0, 3), deposited.slice(3, 6), 'ottanta', ...ending].join(' ');
    const dictated = await draw({ ...unnamed, taxCode: deposited }, [], `Codice fiscale ${dictation}, signor xdemo zcase.`);
    assert.match(dictated, /nato il 01\/01\/80<\/p><p role="status"[^>]*>Nessun nome trovato che corrisponda al codice\.<\/p>/u);
    assert.match(await draw({ ...unnamed, taxCode: deposited }, [], `Codice fiscale ${deposited}.`), new RegExp(String.raw`nato il 01\/01\/80<\/p><div[^>]*><blockquote[^>]*>Codice fiscale ${demoIdentifier(7)}\.<\/blockquote>`, 'u'));
});

const nobody: AgentPatientIdentity = { ...unnamed, taxCode: '' };
const recipient = (fields: Partial<AgentVisitRecipient> = {}): AgentVisitRecipient =>
    ({ choice: { chartId: '', owners: {} }, codes: [], names: [], sources: [], own: '', others: [], block: undefined, ...fields });
const drawChoice = async (given: AgentVisitRecipient, patients: ListedPatient[], identity = nobody, canCreate = false) => renderToStaticMarkup(createElement((await import('@/app/da-decidere/new-patient')).ChartChoice, {
    id: 'scelta', recipient: given, patients, identity, canCreate, disabled: false, onIdentity: () => {}, onChoose: () => {}, documentLabel: (name: string) => name }));
const rows = (html: string) => html.split('<li>').slice(1).map(row => row.replace(/<[^>]+>/gu, '|').replace(/\|+/gu, '|'));
const codeOf = (taxCode: string, text: string, relative = false) => ({ taxCode, passage: { document: null, text, relative } });

test('i nomi letti si vedono con la loro frase, e finché il medico non cerca nessuna scheda è proposta', async () => {
    const names = [{ name: 'Xdemo Zcase', passage: { document: null, text: 'Paziente Xdemo Zcase.', relative: false } },
        { name: 'Xdema Zcase', passage: { document: 'Nota', text: 'È qui la figlia, la signora Xdema Zcase.', relative: true } }];
    const html = await drawChoice(recipient({ names }), [chart('uno', { birthYear: 1950 })]);
    assert.deepEqual(rows(html), ['|Xdemo Zcase|Paziente Xdemo Zcase.|Trascrizione|',
        '|Xdema Zcase|È qui la figlia, la signora Xdema Zcase.|Nota|La frase nomina un familiare o un accompagnatore.|Cerca fra le schede|']);
    assert.match(html, /<input type="search"[^>]*value=""/u);
    assert.doesNotMatch(html, /È questa persona|anno stimato/u);
});

test('un nome intero si può usare per una nuova scheda, con l’avviso se il familiare è nella frase dopo, quello di un familiare no', async () => {
    const names = [{ name: 'Xdemo Zcase', passage: { document: null, text: 'Paziente Xdemo Zcase.', relative: false } },
        { name: 'Xdema Zcase', passage: { document: null, text: 'È qui la figlia Xdema Zcase.', relative: true } }, { name: 'Zsample', passage: { document: null, text: 'Signor Zsample.', relative: false } },
        { name: 'Qav Zrow', passage: { document: null, text: 'Paziente Qav Zrow. La figlia riferisce tosse.', relative: 'after' as const } }];
    const html = await drawChoice(recipient({ names }), [chart('uno', { birthYear: 1950 })], nobody, true);
    assert.deepEqual(rows(html).map(row => ['Usa per una nuova scheda', 'La frase nomina un familiare o un accompagnatore.'].map(text => row.includes(text))), [[true, false], [false, true], [false, false], [true, true]]);
    assert.match(html, /aria-describedby="scelta-nome-0"[^>]*>Usa per una nuova scheda</u);
    assert.doesNotMatch(await drawChoice(recipient({ names }), []), /Usa per una nuova scheda/u);
});

test('un altro nome per la nuova scheda toglie «È un’altra persona»', async () => {
    const { ChartChoice } = await import('@/app/da-decidere/new-patient');
    const chosen: AgentPatientIdentity[] = [], names = [{ name: 'Xdemo Zcase', passage: { document: null, text: 'Paziente Xdemo Zcase.', relative: false } }];
    let shown: ReturnType<typeof controls> = [];
    const Choice = () => {
        shown = controls(ChartChoice({ id: 'scelta', recipient: recipient({ names }), patients: [], identity: { ...nobody, birthYear: 1950, namesakes: ['uno:1'] }, canCreate: true, disabled: false,
            onIdentity: value => { chosen.push(value); }, onChoose: () => {}, documentLabel: name => name }));
        return null;
    };
    renderToStaticMarkup(createElement(Choice));
    shown.find(({ props }) => props.children === 'Usa per una nuova scheda')?.props.onClick?.();
    assert.deepEqual(chosen, [{ ...nobody, ...xdemo, birthYear: 1950, namesakes: undefined }]);
});

test('senza codice la nuova scheda chiede la nascita e propone quella letta, senza riempirla', async () => {
    const { NewPatient } = await import('@/app/da-decidere/new-patient');
    const drawNew = (identity: AgentPatientIdentity, otherTaxCodes?: string[]) => {
        const given = form(identity, [], 'Paziente Xdemo Zcase, nato il 3 marzo 1950.');
        return renderToStaticMarkup(createElement(NewPatient, { ...given, review: { ...given.review, otherTaxCodes } }));
    };
    const html = drawNew(nobody, []);
    assert.match(html, /Data di nascita<input type="date"[^>]*value=""/u);
    assert.match(html, /Oppure anno stimato<input inputMode="numeric"[^>]*value=""/u);
    assert.deepEqual(rows(html), ['|03/03/1950|Paziente Xdemo Zcase, nato il 3 marzo 1950.|Trascrizione|']);
    assert.match(html, /aria-pressed="false"[^>]*>03\/03\/1950</u);
    assert.match(drawNew({ ...nobody, birthDate: '1950-03-03' }, []), /aria-pressed="true"[^>]*>03\/03\/1950</u);
    assert.doesNotMatch(drawNew(nobody), /Data di nascita|anno stimato/u);
    assert.doesNotMatch(drawNew({ ...nobody, taxCode: deposited }, []), /anno stimato/u);
    assert.match(drawNew({ ...nobody, taxCode: deposited, birthYear: 1980 }, []), /anno stimato<input[^>]*value="1980"/u);
});

test('ogni riga dell’elenco distingue gli omonimi, e un’archiviata si vede ma non si sceglie', async () => {
    const html = await drawChoice(recipient(), [chart('uno', { birthYear: 1950 }), chart('due', { birthYear: 1985 }),
        chart('tre', { birthDate: new Date('1980-01-01'), taxCode: corrected }), chart('quattro', { isArchived: true })], { ...nobody, ...xdemo });
    assert.deepEqual(rows(html).map(row => row.replace('|È un’altra persona', '')), [
        '|Zcase Xdemo|anno stimato 1950 · senza codice fiscale|È questa persona|Apri scheda|', '|Zcase Xdemo|anno stimato 1985 · senza codice fiscale|È questa persona|Apri scheda|',
        `|Zcase Xdemo|01/01/1980 · ${corrected}|È questa persona|Apri scheda|`, '|Zcase Xdemo|senza codice fiscale · archiviata|Apri scheda|']);
});

test('«È un’altra persona» non sta accanto a «È questa persona»: in mezzo c’è «Apri scheda»', async () => {
    const [row = ''] = rows(await drawChoice(recipient(), [chart('uno', { birthYear: 1950 })], { ...nobody, ...xdemo }));
    assert.equal(row, '|Zcase Xdemo|anno stimato 1950 · senza codice fiscale|È questa persona|Apri scheda|È un’altra persona|');
});

test('due schede con gli stessi dati lo dicono, in elenco e dopo la scelta', async () => {
    const twins = [chart('uno', { birthYear: 1960 }), chart('due', { birthYear: 1960, firstName: 'XDEMO' })], warning = 'Un’altra scheda ha gli stessi dati. Aprile entrambe per distinguerle.';
    const count = (html: string) => html.split(warning).length - 1;
    const html = await drawChoice(recipient(), twins, { ...nobody, ...xdemo });
    assert.equal(count(html), 2);
    for (const id of ['uno', 'due']) assert.match(html, new RegExp(`<div id="scelta-simile-${id}"(?:(?!</div>).)*${warning}`, 'u'));
    assert.equal(count(await drawChoice(recipient({ choice: { chartId: 'uno', owners: {} } }), twins)), 1);
    for (const fields of [{ birthYear: 1961 }, { taxCode: corrected }, { isArchived: true }, { firstName: 'Xlist' }, { birthDate: new Date('1960-01-01') }]) {
        assert.equal(count(await drawChoice(recipient({ choice: { chartId: 'uno', owners: {} } }), [twins[0]!, chart('due', { birthYear: 1960, ...fields })])), 0, JSON.stringify(fields));
    }
});

test('il conteggio comprende le schede dal nome simile, che si vedono sempre', async () => {
    const { listCharts } = await import('@/app/da-decidere/new-patient');
    const crowd = Array.from({ length: 25 }, (_, index) => chart(`folla-${index}`, { firstName: 'Persona', lastName: 'Inventata', birthYear: 1950 + index }));
    const patients = [...crowd, chart('madre', { firstName: 'Enote', lastName: 'Casoy', taxCode: corrected }), chart('simile')], named = { ...nobody, ...xdemo };
    const listed = (query: string, identity = named, among = patients) => { const { charts, count } = listCharts(among, query, identity); return [charts.length, charts[0]?.id, count]; };
    assert.deepEqual(listed(corrected), [2, 'simile', '2 schede']);
    assert.deepEqual(listed('xdemo zcase'), [1, 'simile', '1 scheda']);
    assert.deepEqual(listed('nessuno'), [1, 'simile', '1 scheda']);
    assert.deepEqual(listed('nessuno', nobody), [0, undefined, 'Nessuna scheda in questo ambulatorio']);
    assert.deepEqual(listed('inventata'), [21, 'simile', 'Prime 21 schede su 26: aggiungi un’altra parola.']);
    assert.deepEqual(listed('inventata', nobody), [20, 'folla-0', 'Prime 20 schede su 25: aggiungi un’altra parola.']);
    assert.deepEqual(listed('inventata', named, patients.slice(5)), [21, 'simile', '21 schede']);
});

test('la ricerca trova per nome in qualunque ordine, nascita o codice, senza accenti né apostrofi', async () => {
    const { findCharts } = await import('@/app/da-decidere/new-patient');
    const charts = [chart('uno', { birthYear: 1950 }), chart('due', { birthDate: new Date('1985-12-10'), taxCode: corrected }),
        chart('tre', { firstName: 'Xalpphà', lastName: 'D’Zalias' }), chart('quattro', { firstName: 'Xone', lastName: 'De Xset' })];
    for (const [query, found] of [['', []], ['  ', []], ['xdemo zcase', ['uno', 'due']], ['Zcase Xdemo 1950', ['uno']], ['zcase 10/12/1985', ['due']], [corrected.toLowerCase(), ['due']],
        ['Xalpha', []], ['xalppha dzalias', ['tre']], ['D\'Zalias', ['tre']], ['Dexset', ['quattro']], ['zsample', []]] as const) {
        assert.deepEqual(findCharts(charts, query).map(({ id }) => id), found, query);
    }
});

test('con un codice nel testo si risponde «Di chi è?» prima di cercare', async () => {
    const codes = [codeOf(corrected, `Codice fiscale della mamma ${corrected}.`, true)], patients = [chart('uno', { taxCode: corrected }), chart('due')];
    const asked = await drawChoice(recipient({ codes }), patients, { ...nobody, ...xdemo });
    assert.match(asked, new RegExp(`<legend>Di chi è ${corrected}\\?</legend>`, 'u'));
    assert.match(asked, /La frase nomina un familiare o un accompagnatore\./u);
    assert.doesNotMatch(asked, /checked=""|type="search"|È questa persona/u);
    const own = await drawChoice(recipient({ codes, own: corrected, choice: { chartId: '', owners: { [corrected]: 'patient' } } }), patients, { ...nobody, ...xdemo });
    assert.doesNotMatch(own, /type="search"|È questa persona/u);
    const other = await drawChoice(recipient({ codes, others: [corrected], choice: { chartId: '', owners: { [corrected]: 'other' } } }), patients, { ...nobody, ...xdemo });
    assert.deepEqual(rows(other).map(row => [/È questa persona/u.test(row), /Hai indicato che il codice è di un’altra persona\./u.test(row)]), [[false, true], [true, false]]);
});

test('cambiare la risposta sul codice toglie la scheda scelta', async () => {
    const { ChartOwner } = await import('@/app/da-decidere/new-patient');
    const choices: AgentRecipientChoice[] = [], choice: AgentRecipientChoice = { chartId: 'uno', owners: { [deposited]: 'other' } };
    const shown = controls(ChartOwner({ id: 'scelta', code: codeOf(corrected, corrected), choice, documentLabel: name => name, onChoose: value => { choices.push(value); } }));
    for (const { props } of shown) props.onChange?.({ target: { value: '' } });
    assert.deepEqual(choices, ['patient', 'other'].map(owner => ({ chartId: '', owners: { [deposited]: 'other', [corrected]: owner } })));
});

test('la scheda scelta resta sola, con la nascita, e si può cambiare', async () => {
    const html = await drawChoice(recipient({ choice: { chartId: 'due', owners: {} } }), [chart('uno', { birthYear: 1950 }), chart('due', { birthYear: 1985 })], { ...nobody, ...xdemo });
    assert.match(html, /Zcase Xdemo<\/strong><span[^>]*>anno stimato 1985 · senza codice fiscale/u);
    assert.doesNotMatch(html, /anno stimato 1950|type="search"|È questa persona/u);
    assert.match(html, />Cambia scheda</u);
});

test('un altro codice indicato dal medico non passa per un codice del deposito', async () => {
    const given = form({ ...xdemo, taxCode: deposited }, [chart('altro', { taxCode: corrected })]);
    const html = renderToStaticMarkup(createElement((await import('@/app/da-decidere/new-patient')).NewPatient, { ...given, review: { ...given.review, otherTaxCodes: [] } }));
    assert.match(html, /la visita non si collega: hai indicato un altro codice fiscale\./u);
    assert.ok(!html.includes(otherCode));
});
