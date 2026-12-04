import assert from 'node:assert/strict';
import test from 'node:test';
import { checkDashCopy, dashCopyRows, isDashCopySource } from './clinical-copy-dash.mjs';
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

test('new dashes are rejected in Web literals, Apple strings and localization values', () => {
    const file = 'components/notification.tsx';
    const swift = 'native/MediFlowAppleApp/Sources/Confirmation.swift';
    const resources = 'native/MediFlowAppleApp/Resources/Localizable.xcstrings';
    const dash = '\u2014';
    const bad = [
        ...dashCopyRows(file, `<button aria-label="Apri ${dash} Diario">Diario</button>`),
        ...dashCopyRows(file, String.raw`toast.error('Verifica \u2014 dati mancanti')`),
        ...dashCopyRows(file, '<span>Apri &#x2014; Diario</span>'),
        ...dashCopyRows(swift, String.raw`Text("Apri \u{2014} Diario")`),
        ...dashCopyRows(swift, String.raw`Text(#"Apri \#u{2014} Diario"#)`),
        ...dashCopyRows(resources, String.raw`{"value":"Apri \u2014 Diario"}`),
    ];
    assert.equal(checkDashCopy(bad, {}).violations.length, 6);
    assert.deepEqual(dashCopyRows(file, '<button aria-label="Apri il diario">Diario</button>'), []);
    assert.deepEqual(dashCopyRows(swift, `// Citazione ${dash} fuori dall’interfaccia\nText("Apri il diario")`), []);
    assert.equal(isDashCopySource(file), true);
    assert.equal(isDashCopySource(swift), true);
    assert.equal(isDashCopySource(resources), true);
    assert.equal(isDashCopySource('components/__fixtures__/research-citation.ts'), false);
    assert.equal(isDashCopySource('docs/research/excerpt.md'), false);
});

test('one existing dash fragment is allowed in place, an additional copy or edit is rejected', () => {
    const file = 'app/clinical/page.tsx';
    const dash = '\u2014';
    const [existing] = dashCopyRows(file, `<p>Apri ${dash} Diario</p>`);
    const baseline = { [file]: [existing.text] };
    assert.deepEqual(checkDashCopy([existing], baseline).violations, []);
    assert.deepEqual(checkDashCopy([existing, { ...existing, line: 12 }], baseline).violations.map(row => row.line), [12]);
    assert.equal(checkDashCopy([existing, { ...existing, file: 'app/new.tsx' }], baseline).violations.length, 1);
    assert.equal(checkDashCopy(dashCopyRows(file, `<p>Chiudi ${dash} Diario</p>`), baseline).violations.length, 1);
});
