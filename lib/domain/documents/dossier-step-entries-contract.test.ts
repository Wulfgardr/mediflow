import assert from 'node:assert/strict';
import fs from 'node:fs';
import test from 'node:test';
import {
    buildDossierStepEntriesRequest, DOSSIER_STEP_ENTRIES_JSON_SCHEMA, DOSSIER_STEP_ENTRIES_MAX_ENTRIES,
    DOSSIER_STEP_ENTRY_STATUSES, normalizeStepEntryDate, parseDossierStepEntriesResponse, parseStepReference,
} from './dossier-step-entries-contract';
import { dossierStepEntriesPrompt } from './dossier-step-entries-prompt';
import { dossierPagedMap, dossierStepId } from './dossier-step-map';
import { fixtureSha256, fixtureStepMap } from './fixtures/dossier-step-entries-fixture';

const validEntry = { kind: 'therapy', concept: 'levotiroxina', subject: 'patient', reportedBy: 'physician', status: 'present', eventDate: '2026-02-04', dose: '50 mcg', steps: ['3.2'] };
const valid = { abstention: 'none', documentDate: '2026-02-08', entries: [validEntry] };

test('la richiesta porta solo riferimenti brevi e testo dei passi della versione corrente', () => {
    const outcome = buildDossierStepEntriesRequest(fixtureStepMap('referto-endocrinologia'), { documentType: ' Referto  specialistico ', verifiedDocumentDate: '2026-02-08' });
    assert.equal(outcome.kind, 'request');
    const request = outcome.kind === 'request' ? outcome.request : null;
    assert.deepEqual(Object.keys(request!).sort(), ['documentDate', 'documentType', 'schemaVersion', 'sourceSha256', 'steps']);
    assert.equal(request!.sourceSha256, fixtureSha256('referto-endocrinologia'));
    assert.equal(request!.documentType, 'Referto specialistico');
    assert.equal(request!.documentDate, '2026-02-08');
    assert.deepEqual(request!.steps.slice(0, 2).map((step) => step.ref), ['1.1', '1.2']);
    assert.ok(request!.steps.every((step) => Object.keys(step).join() === 'ref,text'));
    const prompt = dossierStepEntriesPrompt(request!);
    assert.match(prompt, /\[2\.4\] Il foglio domiciliare riporta levotiroxina 75 mcg al giorno\./u);
    assert.match(prompt, /Data del documento verificata: 2026-02-08\./u);
    assert.doesNotMatch(prompt, /v1:[a-f0-9]{64}/u);
});

test('una data non verificata non entra nella richiesta e una mappa assente produce un’astensione', () => {
    const unverified = buildDossierStepEntriesRequest(fixtureStepMap('referto-endocrinologia'), { verifiedDocumentDate: '2026-02-30' });
    assert.equal(unverified.kind === 'request' && unverified.request.documentDate, null);
    assert.deepEqual(buildDossierStepEntriesRequest({ schemaVersion: 1, sourceSha256: fixtureSha256('referto-endocrinologia'), kind: 'unavailable', reason: 'resource_limit' }),
        { kind: 'abstained', reason: 'map_unavailable' });
    const sha = fixtureSha256('referto-endocrinologia');
    const huge = dossierPagedMap(sha, [{ page: 1, status: 'unlocated', steps: Array.from({ length: 80 }, (_, index) => ({ id: dossierStepId(sha, 1, index + 1), text: 'x'.repeat(1_000), bounds: null })) }]);
    assert.deepEqual(buildDossierStepEntriesRequest(huge), { kind: 'abstained', reason: 'too_large' });
});

test('lo schema è chiuso a ogni livello e lega gli stati al tipo di voce', () => {
    const objects: Array<Record<string, unknown>> = [];
    const visit = (node: unknown) => {
        if (Array.isArray(node)) return node.forEach(visit);
        if (!node || typeof node !== 'object') return;
        const record = node as Record<string, unknown>;
        if (record.type === 'object') objects.push(record);
        Object.values(record).forEach(visit);
    };
    visit(DOSSIER_STEP_ENTRIES_JSON_SCHEMA);
    assert.ok(objects.length >= 5);
    for (const object of objects) {
        assert.equal(object.additionalProperties, false);
        assert.deepEqual([...(object.required as string[])].sort(), Object.keys(object.properties as object).sort());
    }
    const variants = (DOSSIER_STEP_ENTRIES_JSON_SCHEMA.properties.entries.items.anyOf as ReadonlyArray<{ properties: { kind: { enum: string[] }; status: { enum: string[] } } }>);
    assert.deepEqual(Object.fromEntries(variants.map((variant) => [variant.properties.kind.enum[0], variant.properties.status.enum])),
        JSON.parse(JSON.stringify(DOSSIER_STEP_ENTRY_STATUSES)));
});

test('il contratto non dipende da un motore specifico', () => {
    for (const file of ['dossier-step-entries-contract.ts', 'dossier-step-entries-prompt.ts', 'dossier-step-entries-verifier.ts', 'dossier-step-entries-candidates.ts']) {
        const source = fs.readFileSync(new URL(file, import.meta.url), 'utf8');
        assert.doesNotMatch(source, /ollama|openai|anthropic|ai-providers|keep_alive|num_ctx/iu, file);
    }
    assert.doesNotMatch(JSON.stringify(DOSSIER_STEP_ENTRIES_JSON_SCHEMA), /ollama|format|keep_alive|options/iu);
});

test('il parser accetta solo risposte del contratto', () => {
    const parsed = parseDossierStepEntriesResponse(JSON.stringify(valid));
    assert.equal(parsed.ok, true);
    const rejected: Array<[unknown, string]> = [
        ['{', 'not_json'],
        [[], 'not_object'],
        [{ ...valid, note: 'x' }, 'unexpected_fields'],
        [{ ...valid, abstention: 'maybe' }, 'abstention_invalid'],
        [{ ...valid, abstention: 'unreadable' }, 'abstention_with_entries'],
        [{ ...valid, entries: [{ ...validEntry, status: 'performed' }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, kind: 'observation' }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, subject: 'paziente' }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, steps: [] }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, confidence: 0.9 }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, concept: ' ' }] }, 'entry_invalid'],
        [{ ...valid, entries: [{ ...validEntry, concept: 'x'.repeat(161) }] }, 'entry_invalid'],
        [{ ...valid, entries: Array.from({ length: DOSSIER_STEP_ENTRIES_MAX_ENTRIES + 1 }, () => validEntry) }, 'entries_invalid'],
    ];
    for (const [value, error] of rejected) {
        assert.deepEqual(parseDossierStepEntriesResponse(typeof value === 'string' ? value : JSON.stringify(value)), { ok: false, error }, JSON.stringify(value).slice(0, 80));
    }
    const bracketed = parseDossierStepEntriesResponse({ ...valid, entries: [{ ...validEntry, steps: ['[3.2]', '3.2', '[2.4]'] }] });
    assert.deepEqual(bracketed.ok && bracketed.response.entries[0].steps, ['3.2', '2.4']);
    const abstained = parseDossierStepEntriesResponse({ abstention: 'no_clinical_facts', documentDate: '', entries: [] });
    assert.equal(abstained.ok && abstained.response.entries.length, 0);
});

test('riferimenti e date seguono un formato unico', () => {
    const sha = 'a'.repeat(64);
    assert.deepEqual(parseStepReference(`v1:${sha}:3:2`), { sourceSha256: sha, page: 3, ordinal: 2 });
    assert.deepEqual(parseStepReference(`v1:${sha}:3:2:ocr:${'b'.repeat(64)}`), { sourceSha256: sha, page: 3, ordinal: 2 });
    assert.deepEqual(parseStepReference('3.2'), { sourceSha256: null, page: 3, ordinal: 2 });
    assert.equal(parseStepReference('3,2'), null);
    assert.equal(normalizeStepEntryDate('4/2/2026'), '2026-02-04');
    assert.equal(normalizeStepEntryDate('2026-02-29'), null);
    assert.equal(normalizeStepEntryDate(''), '');
});
