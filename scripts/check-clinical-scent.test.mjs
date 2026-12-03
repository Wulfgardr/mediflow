import assert from 'node:assert/strict';
import test from 'node:test';
import { checkClinicalScent, clinicalCopy } from './check-clinical-scent.mjs';

const read = source => clinicalCopy('app/clinical/page.tsx', source);
const terms = source => checkClinicalScent(read(source), []).violations.flatMap(row => row.terms);

test('labels, accessible names, local bindings, templates and catalog actions are inspected', () => {
    assert.deepEqual(terms(`const title = pending ? 'Lease' : 'Cache';
        const catalog = { actionLabel: 'Apri endpoint', label: 'Nodo locale' };
        export const Card = () => <section><h2>{title}</h2><button aria-label={\`Payload per \${name}\`}>Home-base</button></section>`),
    ['endpoint', 'Nodo', 'Lease', 'Cache', 'Payload', 'Home-base']);
});

test('hidden technical details are allowed but their controls and initially open content are inspected', () => {
    assert.deepEqual(terms(`<><details><summary>Runtime</summary>Lease</details><Disclosure title="API" defaultOpen={false}>Manifest</Disclosure>
        <details open><summary>Origine</summary>Token</details><Disclosure open={expanded} title="Origine">Database</Disclosure></>`),
    ['Runtime', 'API', 'Token', 'Database']);
});

test('code, field names, comparison keys and clinical abbreviations are not user-facing terms', () => {
    assert.deepEqual(terms(`const payload = fetch('/api/manifest', { cache: 'no-store' });
        const name = kind === 'token' ? 'Referto' : 'Diagnosi';
        const Card = () => <><p hidden>Lease</p><input name="token" data-testid="runtime" placeholder="Codice ICD-11 o AIC" />
        <a href="/api/payload">{name}</a><span>Allergie e terapia attiva</span></>`), []);
});

test('an exception admits one exact phrase in one file and expires when the phrase disappears', () => {
    const [row] = read('<p>Formato JSON</p>');
    const exception = { file: row.file, text: row.text, reason: 'Formato del file da scaricare.' };
    assert.equal(checkClinicalScent([row], [exception]).violations.length, 0);
    assert.equal(checkClinicalScent([row, row], [exception]).violations.length, 1);
    assert.equal(checkClinicalScent([{ ...row, file: 'app/elsewhere.tsx' }], [exception]).violations.length, 1);
    assert.deepEqual(checkClinicalScent([], [exception]).stale, [exception]);
});
