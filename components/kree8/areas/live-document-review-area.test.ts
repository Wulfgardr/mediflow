import assert from 'node:assert/strict';
import test from 'node:test';
import { db } from '../../../lib/db';
import * as encryptedList from '../../../lib/encrypted-list';
import * as formatCount from '../../../lib/format-count';
import * as patientWorkspace from '../../../lib/patient-workspace';
import { element, flatten, mountContract, text } from '../../settings/settings-presentation.test-support.ts';

const file = 'components/kree8/areas/live-document-review-area.tsx';
const key = () => crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
const insight = (id: string) => ({ id, date: '2026-01-01T00:00:00.000Z', summary: 'Sintesi inventata' });

function syntheticPatient(id: string) {
    return { id, name: `Paziente ${id}`, modulesHref: `/patients/${id}`, raw: { id } };
}

function attachmentsTable() {
    return {
        query: ({ patientId }: { patientId: string }) => ({
            toArray: async () => [{ id: `doc-${patientId}`, patientId, name: `Referto ${patientId} sintetico`, createdAt: '2026-01-02T00:00:00.000Z' }],
        }),
    };
}

function mountReview() {
    const empty = { query: () => ({ toArray: async () => [] }) };
    const live: { querier?: () => Promise<unknown>; value?: unknown } = {};
    const props: Record<string, unknown> = { onOpenArea: () => undefined };
    const harness = mountContract(file, 'LiveDocumentReviewArea', {
        props,
        imports: {
            '@/lib/db': { db: {
                entries: empty, therapies: empty, checkups: empty, observations: empty,
                attachments: attachmentsTable(),
                patients: { get: (id: string, options: { signal?: AbortSignal }) => db.patients.get(id, options) },
                getSessionReadSignal: () => db.getSessionReadSignal(),
            } },
            '@/lib/live-query': { useLiveQuery: (querier: () => Promise<unknown>) => { live.querier = querier; return live.value; } },
            '@/lib/patient-workspace': patientWorkspace,
            '@/lib/format-count': formatCount,
            '@/lib/encrypted-list': encryptedList,
            '@/components/privacy-blur': { default: (props: Record<string, unknown>) => element('span', { ...props, 'data-privacy-blur': true }) },
        },
        globals: { console, DOMException },
    });
    const show = (patientId: string) => { props.patient = syntheticPatient(patientId); return text(harness.render()); };
    const blurred = () => flatten(harness.render()).filter(node => node.props['data-privacy-blur']).map(node => text(node));
    const resolve = async () => { live.value = await live.querier!(); return text(harness.render()); };
    return { show, resolve, live, blurred };
}

test('cambio paziente con scheda in errore 500: nessun dato del precedente, documenti del corrente visibili, sintesi mai a zero', async t => {
    db.setKey(await key());
    t.after(() => db.setKey(null));
    const requests: string[] = [];
    t.mock.method(globalThis, 'fetch', async (url: string) => {
        requests.push(String(url));
        if (String(url).endsWith('/synthetic-a')) {
            return Response.json({ id: 'synthetic-a', documentInsights: [insight('a1'), insight('a2'), insight('a3')] });
        }
        return new Response(null, { status: 500, statusText: 'Internal Server Error' });
    });
    const logged = t.mock.method(console, 'error', () => undefined);
    const review = mountReview();

    review.show('synthetic-a');
    const first = await review.resolve();
    assert.match(first, /Sintesi:\s+3/u);
    assert.match(first, /Referto synthetic-a sintetico/u);
    assert.deepEqual(review.blurred(), ['Paziente synthetic-a', 'Paziente synthetic-a', 'Referto synthetic-a sintetico']);

    const switched = review.show('synthetic-b');
    assert.doesNotMatch(switched, /synthetic-a sintetico/u);
    assert.doesNotMatch(switched, /Sintesi:\s+3/u);
    assert.match(switched, /Stato:\s+caricamento/u);

    const current = await review.resolve();
    assert.match(current, /Referto synthetic-b sintetico/u);
    assert.doesNotMatch(current, /synthetic-a/u);
    assert.match(current, /Sintesi:\s+non disponibili/u);
    assert.doesNotMatch(current, /Sintesi:\s+0/u);
    assert.deepEqual(requests, ['/api/patients/synthetic-a', '/api/patients/synthetic-b']);
    assert.equal(logged.mock.callCount(), 1);
    assert.deepEqual([...logged.mock.calls[0]!.arguments], ['Impossibile leggere le sintesi del paziente selezionato.']);
});

test('sessione bloccata durante la lettura della scheda: l’errore risale, nessun conteggio sostitutivo', async t => {
    db.setKey(null);
    t.mock.method(globalThis, 'fetch', async () => { throw new Error('Rete non attesa con sessione bloccata'); });
    const logged = t.mock.method(console, 'error', () => undefined);
    const review = mountReview();
    review.show('synthetic-locked');
    await assert.rejects(review.live.querier!(), (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
    assert.equal(logged.mock.callCount(), 0);
});

test('scheda selezionata non restituita (404): sintesi non disponibili, non zero', async t => {
    db.setKey(await key());
    t.after(() => db.setKey(null));
    t.mock.method(globalThis, 'fetch', async () => new Response(null, { status: 404 }));
    const review = mountReview();
    review.show('synthetic-missing');
    const rendered = await review.resolve();
    assert.match(rendered, /Sintesi:\s+non disponibili/u);
    assert.match(rendered, /Referto synthetic-missing sintetico/u);
});
