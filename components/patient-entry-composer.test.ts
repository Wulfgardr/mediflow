import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as attachments from '../lib/attachment-collection-client.ts';
import * as richText from '../lib/clinical-rich-text.ts';
import * as draftItems from '../lib/entry-surface/draft-items.ts';
import type { SurfaceItem } from '../lib/entry-surface/draft-items.ts';
import * as unregistered from '../lib/entry-surface/unregistered-changes.ts';
import * as commitFlow from '../lib/entry-surface/visit-commit-flow.ts';
import * as seed from './entry-surface/seed.ts';
import * as localDraft from '../lib/entry-local-draft.ts';
import * as lockedFields from '../lib/locked-field-guard.ts';
import * as identity from '../lib/patient-identity.ts';
import * as vaccination from '../lib/vaccination-line.ts';
import { element, find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

const PATIENT = 'paziente-sintetico';
const LOST = 'risposta persa';
type Row = Record<string, unknown> & { id: string; content: string; version: number };
function call(value: unknown, ...args: unknown[]): unknown {
    assert.ok(typeof value === 'function');
    return value(...args);
}
type Draft = { entryAttempt: string; items: object[]; assessment?: unknown; attachmentIds?: string[]; entry: Record<string, unknown> };

function surface(t: TestContext, options: { therapies?: object; patientUnread?: boolean; recovered?: Partial<localDraft.EntryLocalDraft>; rows?: Map<string, Row> } = {}) {
    const rows = options.rows ?? new Map<string, Row>();
    let { recovered } = options;
    const corrections: unknown[] = [];
    const toasts: { title: string }[] = [];
    const net = { loseWrite: false, loseRead: false, loseCorrection: false, documentsChanged: false, confirmed: true, voiceOpen: false, reading: Promise.resolve(), draftAnswer: Promise.resolve(Response.json({})), draft: '', toasts, writes: 0, uploads: 0, attempts: new Array<string>(), documents: new Array<object>(), cleared: 0, corrections, patientVersion: 1 };
    const drawn: { existing?: draftItems.ExistingRecords } = {};
    const store = (row: Row) => {
        net.writes++;
        if (rows.has(row.id)) return false;
        rows.set(row.id, { ...row, version: 1, createdAt: new Date('2026-12-25T10:00:00Z') });
        return true;
    };
    t.mock.method(console, 'error', () => {});
    const db = {
        entries: {
            query: ({ entryId }: { entryId: string }) => ({ toArray: async () => {
                await net.reading;
                if (net.loseRead) throw new Error(LOST);
                return [...rows.values()].filter(row => row.id === entryId);
            } }),
            add: async (row: Row) => {
                const written = store(row);
                if (net.loseWrite) throw new Error(LOST);
                if (!written) throw new Error('409');
            },
        },
        correctDiaryEntry: async (entry: Row, changes: { version: number; content: string }) => {
            net.corrections.push(changes);
            const current = rows.get(entry.id)!;
            if (current.version !== changes.version) throw new Error('409');
            rows.set(entry.id, { ...current, content: changes.content, version: current.version + 1 });
            if (net.loseCorrection) throw new Error(LOST);
        },
        attachments: { add: async (file: object) => { net.uploads++; net.documents.push(file); if (net.documentsChanged) throw new attachments.AttachmentCollectionChangedError(); } },
        ambulatories: { toArray: async () => [{ id: 'ambulatorio', isDefault: true }] },
        getSessionReadSignal: () => new AbortController().signal,
        prepareVisitCommit: async (draft: Draft & { expectedVersion: number }) => {
            if (draft.expectedVersion !== net.patientVersion) throw new Error('Profilo cambiato');
            return draft;
        },
    };
    const pass = ({ children }: { children?: unknown }) => children;
    const nothing = () => null;
    const mounted = mountContract('components/patient-entry-composer.tsx', 'PatientEntryComposer', {
        imports: {
            '@/lib/patient-identity': identity, '@/lib/entry-local-draft': localDraft, '@/components/entry-surface/seed': seed,
            '@/hooks/use-entry-local-draft': { useEntryLocalDraft: (_patient: string, value: localDraft.EntryLocalDraft, restore: (draft: localDraft.EntryLocalDraft) => void) => (recovered && restore({ ...value, ...recovered }), recovered = undefined, net.draft = value.content, { state: 'ready', saved: true, error: '', hasDraft: true,
                clear: async () => { net.cleared++; }, preserveAttempt: async (attempt: string) => { net.attempts.push(attempt); assert.equal(net.writes, 0); } }) },
            'next/navigation': { useParams: () => ({ id: PATIENT }) },
            'react-dropzone': { useDropzone: ({ onDrop }: { onDrop: unknown }) => ({ isDragActive: false, getRootProps: () => ({ 'data-drop': onDrop }), getInputProps: () => ({}) }) },
            uuid: { v4: () => crypto.randomUUID() },
            '@/components/ui/ink-state': { InkState: pass },
            '@/components/clinical-rich-text-editor': { ClinicalRichTextEditor: (props: Record<string, unknown>) => element('editor', props) },
            '@/components/patient-sheet-sources': { PatientSheetSources: nothing },
            '@/components/clinical-rich-text-content': { ClinicalRichTextContent: ({ content }: { content: string }) => richText.clinicalRichTextToPlainText(content) },
            '@/lib/attachment-collection-client': { ...attachments, AttachmentCollectionView: { capture: () => ({}) } },
            '@/lib/db': { db }, '@/lib/locked-field-guard': lockedFields, '@/lib/clinical-rich-text': richText,
            '@/lib/live-query': { notifyDbChange: () => {}, useLiveQueryState: (_read: unknown, _deps: unknown, _initial: unknown, [table]: string[]) => {
                const refresh = () => {};
                if (table === 'patients') return options.patientUnread ? { data: undefined, error: null, loading: true, refresh }
                    : { data: { id: PATIENT, firstName: 'Qax', lastName: 'Sintetica', version: net.patientVersion }, error: null, loading: false, refresh };
                if (table === 'therapies') return { data: [], error: null, loading: false, refresh, ...options.therapies };
                return { data: table === 'attachments' ? net.documents : [], error: null, loading: false, refresh };
            } },
            '@/components/ui/toast-provider': { useToast: () => ({ showToast: (toast: { title: string }) => { net.toasts.push(toast); } }) },
            '@/components/ui/confirm-dialog': { useConfirm: () => async () => ({ confirmed: net.confirmed }) },
            '@/components/runtime-twin-design': { useRuntimeTwinDesign: () => ({ pendingVoice: false }), useRuntimeTwinPendingForm: () => {} },
            '@/components/privacy-blur': { default: (props: Record<string, unknown>) => element('privacy-blur', props) },
            '@/components/local-voice-recorder': { LocalVoiceRecorderPanel: ({ reviewGuard }: { reviewGuard: { current: unknown } }) => { reviewGuard.current = () => net.voiceOpen; return null; } },
            '@/components/entry-surface/draft-elements': {
                DraftElements: (props: Record<string, unknown>) => element('elements', props), ReviewElements: (props: Record<string, unknown>) => element('review-elements', props), itemDetail: () => '',
                useSurfaceChips: (_text: string, _state: unknown, existing: draftItems.ExistingRecords) => { drawn.existing = existing; return { chips: [] }; },
            },
            '@/lib/entry-surface/catalog-index-store': { loadClinicalEntryCatalog: () => {} },
            '@/lib/local-voice/clinical-vocabulary': { buildLocalVoiceVocabulary: () => [] },
            '@/lib/entry-surface/draft-items': draftItems, '@/lib/vaccination-line': vaccination, '@/lib/entry-surface/visit-commit-flow': commitFlow,
            '@/lib/entry-surface/unregistered-changes': unregistered, '@/lib/diary-revision-envelope': { LEGACY_REVISION_MESSAGE: 'revisione' },
            '@/lib/visit-commit-client': { sendVisitCommit: async (draft: Draft) => {
                const written = store({ id: draft.entryAttempt, patientId: PATIENT, version: 1, ...draft.entry, content: String(draft.entry.content), attachments: draft.attachmentIds,
                    metadata: { assessment: draft.assessment, visitItems: draft.items.map(item => ({ ...item, sourceEntryId: draft.entryAttempt })) } });
                if (written) net.patientVersion++;
                return net.loseWrite ? { outcome: 'uncertain' } : written ? { outcome: 'committed', receipt: { entryId: draft.entryAttempt, items: [] } }
                    : { outcome: 'rejected', status: 409, code: 'VISIT_ATTEMPT_CONFLICT' };
            } },
            '@/lib/patient-document-create-client': { patientDocumentScope: async () => 'ambulatorio' },
        },
        globals: { fetch: () => net.draftAnswer, requestAnimationFrame: () => 0, performance, structuredClone, console, FileReader: class {
            result = 'data:text/plain;base64,QQ=='; onload?: () => void;
            readAsDataURL() { queueMicrotask(() => this.onload?.()); }
        } },
    });
    const node = (match: (value: TestNode) => boolean) => find(mounted.render(), match);
    const button = (label: string) => node(value => value.type === 'button' && (text(value).trim() === label || value.props['aria-label'] === label));
    const sender = () => { const { onSubmit } = node(value => value.type === 'form').props; return () => call(onSubmit, { preventDefault() {} }); };
    const submit = () => call(node(value => value.type === 'form').props.onSubmit, { preventDefault() {} });
    return {
        rows, net, drawn, button, submit, sender,
        shown: () => text(mounted.render()).replace(/\s+/gu, ' '),
        covered: () => flatten(mounted.render()).filter(value => value.type === 'privacy-blur').map(value => text(value)).join('\n'),
        has: (label: string) => flatten(mounted.render()).some(value => value.type === 'button' && text(value).trim() === label),
        press: (label: string) => call(button(label).props.onClick),
        inert: (type: string) => flatten(mounted.render()).some(value => value.props.inert === true && flatten(value.props.children).some(child => child.type === type)),
        write(html: string) { if (!this.inert('editor')) call(node(value => value.type === 'editor').props.onChange, html); },
        review: (checked: boolean) => call(node(value => value.props.type === 'checkbox').props.onChange, { target: { checked } }),
        choose: (label: string, value: string) => call(node(item => item.props['aria-label'] === label).props.onChange, { target: { value } }),
        attach: (...names: string[]) => call(node(value => 'data-drop' in value.props).props['data-drop'], names.map(name => ({ name, size: 1, type: 'text/plain' }))),
        dictate: (value: string) => call(node(item => item.props.id === 'dictated-draft').props.onChange, { target: { value } }),
        elements: (action: draftItems.DraftItemsAction) => call(node(value => value.type === 'elements').props.dispatch, action),
        draftText: () => net.draft,
        dictated: () => node(item => item.props.id === 'dictated-draft').props.value,
        async register() { await submit(); await submit(); },
        async settle(label: string) { this.press(label); await new Promise(resolve => setImmediate(resolve)); },
        async corrected(before: string, after: string) {
            this.write(before);
            await this.lost();
            this.press('Torna alla bozza');
            this.write(after);
            await this.register();
        },
        async lost() { net.loseWrite = net.loseRead = true; await this.register(); net.loseWrite = net.loseRead = false; },
    };
}

const therapy = (id = '6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a01', drugName = 'FARMACO SINTETICO'): SurfaceItem => ({ id, kind: 'therapy', included: true, label: drugName,
    aic: `aic-${id}`, drugName, dosage: '1 al giorno', catalogVersion: 'v', catalogSha256: 's' });

for (const structured of [false, true]) {
    test(`${structured ? 'visita con elementi' : 'solo diario'}: la correzione scritta dopo una risposta persa non sparisce dietro «Registrata»`, async t => {
        const page = surface(t);
        page.write('<p>Pressione 120</p>');
        if (structured) page.elements({ type: 'accept', item: therapy() });
        await page.lost();
        assert.equal(page.rows.size, 1);
        page.press('Torna alla bozza');
        page.write('<p>Pressione 180</p>');
        await page.register();
        assert.equal(page.rows.size, 1);
        assert.equal(page.net.cleared, 0);
        assert.match(page.shown(), /già in scheda.*Pressione 120.*Non registrato.*Pressione 180/u);
        assert.match(page.covered(), /Pressione 120\nPressione 180/u);
        assert.doesNotMatch(page.shown(), /Registrata alle|Nulla è stato scritto/u);
    });
}

test('la correzione registrata corregge la stessa voce, anche se la sua risposta si perde', async t => {
    for (const loseCorrection of [false, true]) {
        const page = surface(t);
        page.write('<p>Pressione 120</p>');
        await page.lost();
        page.press('Torna alla bozza');
        page.write('<p>Pressione 180</p>');
        await page.register();
        page.net.loseCorrection = loseCorrection;
        page.press('Registra la correzione');
        await new Promise(resolve => setImmediate(resolve));
        assert.deepEqual([...page.rows.values()].map(row => [row.content, row.version]), [['<p>Pressione 180</p>', 2]]);
        assert.equal(page.net.corrections.length, 1);
        assert.match(page.shown(), /Registrata alle.*Pressione 180/u);
        assert.equal(page.net.cleared, 1);
    }
});

test('se nel frattempo la voce cambia, la correzione non la sovrascrive e resta sullo schermo', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    page.write('<p>Pressione 180</p>');
    await page.register();
    const [row] = [...page.rows.values()];
    page.rows.set(row!.id, { ...row!, content: '<p>Corretta altrove</p>', version: 2 });
    page.press('Registra la correzione');
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.rows.get(row!.id)?.content, '<p>Corretta altrove</p>');
    assert.match(page.shown(), /In scheda Corretta altrove Non registrato Pressione 180 .*non confermata/u);
    assert.equal(page.net.cleared, 0);
});

test('elementi, tipo, luogo e allegati cambiati dopo una risposta persa risultano uno per uno non registrati', async t => {
    const page = surface(t);
    page.write('<p>Controllo</p>');
    page.elements({ type: 'accept', item: therapy() });
    page.attach('primo.txt');
    await page.lost();
    page.press('Torna alla bozza');
    page.elements({ type: 'remove', id: therapy().id });
    page.elements({ type: 'accept', item: therapy('6b0b8f4e-2f1f-4a0c-9d55-1f9a5c0f0a02', 'SECONDO SINTETICO') });
    page.choose('Tipo di voce', 'remote');
    page.choose('Luogo della voce clinica', 'home');
    page.attach('secondo.txt');
    page.press('Rimuovi allegato primo.txt');
    await page.register();
    assert.equal(page.rows.size, 1);
    assert.equal(page.net.cleared, 0);
    for (const change of ['Tipo di voce', 'Luogo', 'Terapia · SECONDO SINTETICO', 'Rimozione di Terapia · FARMACO SINTETICO', 'Allegato · secondo.txt', 'Rimozione di Allegato · primo.txt']) {
        assert.ok(page.covered().includes(change), change);
    }
    assert.equal(page.has('Registra la correzione'), false);
});

test('se nulla è cambiato, la rilettura dopo una risposta persa conferma la voce', async t => {
    const page = surface(t);
    page.write('<p>Controllo</p>');
    await page.lost();
    await page.press('Rileggi nel diario');
    assert.match(page.shown(), /Registrata alle/u);
    assert.equal(page.net.cleared, 1);
});

test('con una versione della scheda non più attuale non si dice che nulla è stato scritto', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    page.elements({ type: 'accept', item: therapy() });
    await page.lost();
    page.net.patientVersion = 1;
    page.press('Torna alla bozza');
    page.write('<p>Pressione 180</p>');
    page.net.loseRead = true;
    await page.register();
    assert.match(page.shown(), /Esito non confermato/u);
    assert.doesNotMatch(page.shown(), /Nulla è stato scritto/u);
    assert.equal(page.rows.size, 1);
});

test('finché terapie o scheda non sono lette, nessuna voce riconosciuta risulta assente dalla scheda', t => {
    const known = (options: Parameters<typeof surface>[1]) => { const page = surface(t, options); page.shown(); return page.drawn.existing!; };
    assert.equal(known({ therapies: { data: undefined, loading: true } }).therapyAtc, null);
    assert.equal(known({ therapies: { data: undefined, error: new Error(LOST) } }).therapyAtc, null);
    assert.equal(known({ therapies: { data: [{ atc: 'C09AA05' }], error: new Error(LOST) } }).therapyAtc, null);
    assert.deepEqual([...known({ therapies: { data: [{ atc: 'C09AA05' }] } }).therapyAtc!], ['C09AA05']);
    const unread = known({ patientUnread: true });
    assert.deepEqual([unread.diagnosisCodes, unread.exemptionCodes], [null, null]);
});

for (const kind of ['visit', 'note']) {
    test(`una trascrizione non inserita ferma la registrazione di «${kind}» finché non è nel resoconto o cancellata`, async t => {
        const page = surface(t);
        page.write('<p>Pressione 120</p>');
        page.dictate('Allergia sintetica');
        page.choose('Tipo di voce', kind);
        await page.register();
        assert.equal(page.net.writes, 0);
        assert.equal(page.net.cleared, 0);
        assert.deepEqual(page.net.toasts.map(({ title }) => title), ['Trascrizione non inserita', 'Trascrizione non inserita']);
        page.review(true);
        page.press('Inserisci nel resoconto');
        await page.register();
        assert.match([...page.rows.values()][0]!.content, /Pressione 120.*Allergia sintetica/u);
        assert.match(page.shown(), /Registrata alle/u);
        assert.equal(page.net.cleared, 1);
    });
}

test('dopo una risposta persa la trascrizione non inserita ferma la rilettura e poi entra nella correzione', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    page.dictate('Pressione 180');
    await page.settle('Rileggi nel diario');
    assert.equal(page.net.cleared, 0);
    assert.doesNotMatch(page.shown(), /Registrata alle/u);
    page.review(true);
    page.press('Inserisci nel resoconto');
    await page.settle('Rileggi nel diario');
    await page.settle('Registra la correzione');
    assert.match([...page.rows.values()][0]!.content, /Pressione 120.*Pressione 180/u);
    assert.equal(page.net.cleared, 1);
});

test('con una registrazione vocale aperta «Rileggi nel diario» non chiude la voce e torna dove la registrazione si vede', async t => {
    for (const after of ['<p>Pressione 120</p>', '<p>Pressione 180</p>']) {
        const page = surface(t);
        page.write('<p>Pressione 120</p>');
        await page.lost();
        page.press('Torna alla bozza');
        page.write(after);
        await page.submit();
        page.net.voiceOpen = true;
        await page.settle('Rileggi nel diario');
        assert.equal(page.net.cleared, 0);
        assert.doesNotMatch(page.shown(), /Registrata alle|già in scheda|Che cosa verrà registrato/u);
        page.net.voiceOpen = false;
        await page.settle('Rileggi nel diario');
        assert.match(page.shown(), after.includes('120') ? /Registrata alle/u : /Non registrato Pressione 180/u);
    }
});

test('mentre la voce viene riletta o registrata, testo ed elementi non si possono cambiare', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    const reading = Promise.withResolvers<void>();
    page.net.reading = reading.promise;
    page.press('Rileggi nel diario');
    page.write('<p>Pressione 120, corretto a 180</p>');
    reading.resolve();
    await new Promise(resolve => setImmediate(resolve));
    assert.match(page.shown(), /Registrata alle/u);
    assert.doesNotMatch(page.draftText(), /180/u);

    const sending = surface(t);
    sending.write('<p>Controllo</p>');
    sending.elements({ type: 'accept', item: therapy() });
    await sending.submit();
    assert.equal(sending.inert('review-elements'), false);
    const registration = sending.submit();
    assert.equal(sending.inert('review-elements'), true);
    await registration;
});

test('se la rilettura non riesce, il testo torna modificabile', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    page.net.loseRead = true;
    await page.settle('Rileggi nel diario');
    assert.equal(page.inert('editor'), false);
});

test('l’elaborazione arrivata tardi non sostituisce il testo cambiato nel frattempo', async t => {
    const page = surface(t);
    page.dictate('Testo iniziale');
    const answer = Promise.withResolvers<Response>();
    page.net.draftAnswer = answer.promise;
    page.press('Elabora bozza');
    page.dictate('Testo corretto a mano');
    answer.resolve(Response.json({ draftText: 'Testo elaborato' }));
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(page.dictated(), 'Testo corretto a mano');
});

test('due invii nello stesso istante registrano una sola visita', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.submit();
    const send = page.sender();
    await Promise.all([send(), send()]);
    assert.deepEqual([page.net.writes, page.rows.size], [1, 1]);
});

test('dopo un invio non riuscito si può inviare di nuovo', async t => {
    const page = surface(t);
    page.write('<p>Controllo</p>');
    page.attach('referto.txt');
    page.net.documentsChanged = true;
    await page.register();
    page.net.documentsChanged = false;
    await page.submit();
    assert.deepEqual([page.net.uploads, page.rows.size], [2, 1]);
});

test('il tentativo è conservato prima dell’invio, una volta sola', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    await page.submit();
    assert.deepEqual(page.net.attempts, [...page.rows.keys()]);
});

for (const [name, content] of [['stesso testo', '<p>Controllo</p>'], ['testo svuotato e riscritto', '']] as const) {
    test(`dopo un ricaricamento con ${name} la visita e il suo allegato non si registrano due volte`, async t => {
        const before = surface(t);
        before.write('<p>Controllo</p>');
        before.attach('referto.txt');
        await before.lost();
        const after = surface(t, { rows: before.rows, recovered: { content, entryAttempt: before.net.attempts[0] } });
        after.net.documents.push(...before.net.documents);
        after.shown();
        after.write('<p>Controllo</p>');
        after.attach('referto.txt');
        after.net.loseRead = true;
        await after.register();
        assert.deepEqual([after.net.uploads, after.net.writes], [0, 0]);
        assert.match(after.shown(), /Registrazione non confermata/u);
        after.net.loseRead = false;
        await after.submit();
        assert.deepEqual([after.net.uploads, after.net.writes, after.rows.size], [0, 0, 1]);
        assert.match(after.shown(), /già in scheda.*Allegato · referto\.txt, un file con questo nome è già nella voce/u);
    });
}

test('un allegato già caricato ma non collegato lo dice', async t => {
    const page = surface(t);
    page.write('<p>Controllo</p>');
    page.net.loseWrite = page.net.loseRead = true;
    page.attach('referto.txt');
    await page.register();
    page.net.loseWrite = page.net.loseRead = false;
    for (const row of page.rows.values()) row.attachments = [];
    await page.submit();
    assert.match(page.shown(), /Allegato · referto\.txt, già fra i documenti ma non collegato alla voce/u);
});

test('la correzione riuscita con risposta persa non risulta da riprovare se resta solo un elemento', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    page.write('<p>Pressione 180</p>');
    page.elements({ type: 'accept', item: therapy() });
    await page.register();
    page.net.loseCorrection = true;
    await page.settle('Registra la correzione');
    assert.match(page.shown(), /In scheda Pressione 180 Non registrato Terapia · FARMACO SINTETICO/u);
    assert.doesNotMatch(page.shown(), /non confermata/u);
});

test('se la voce è stata eliminata altrove, la schermata non la dà più per presente e tiene la correzione', async t => {
    const page = surface(t);
    await page.corrected('<p>Pressione 120</p>', '<p>Pressione 180</p>');
    page.rows.clear();
    await page.settle('Registra la correzione');
    assert.match(page.shown(), /La voce non è più in scheda.*Non registrato.*Pressione 180/u);
    assert.doesNotMatch(page.shown(), /già in scheda|In scheda|Pressione 120/u);
    assert.equal(page.has('Registra la correzione'), false);
    assert.equal(page.net.cleared, 0);
});

test('«Scarta le modifiche» chiede conferma prima di cancellare la bozza', async t => {
    const page = surface(t);
    await page.corrected('<p>Pressione 120</p>', '<p>Pressione 180</p>');
    page.net.confirmed = false;
    await page.settle('Scarta le modifiche');
    assert.equal(page.net.cleared, 0);
    assert.match(page.shown(), /Non registrato Pressione 180/u);
    page.net.confirmed = true;
    await page.settle('Scarta le modifiche');
    assert.equal(page.net.cleared, 1);
    assert.match(page.shown(), /Registrata alle.*Pressione 120/u);
});

test('la correzione che cambia un richiamo avvisa che i richiami restano da aggiornare', async t => {
    const line = (day: string) => `<p>${vaccination.formatVaccinationLine({ vaccine: 'antinfluenzale', followUpDate: day })}</p>`;
    const page = surface(t);
    await page.corrected(line('2027-01-10'), line('2027-02-10'));
    assert.match(page.shown(), /La rettifica non cambia i richiami in Oggi/u);
});

test('una voce che la sessione non decifra non si può correggere', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    const [row] = [...page.rows.values()];
    page.rows.set(row!.id, { ...row!, content: lockedFields.LOCKED_DATA_PLACEHOLDER });
    page.press('Torna alla bozza');
    page.write('<p>Pressione 180</p>');
    await page.register();
    assert.match(page.shown(), /Non registrato Pressione 180/u);
    assert.equal(page.has('Registra la correzione'), false);
});

test('se al secondo invio fallisce il caricamento di un allegato, la voce già registrata viene comunque ritrovata', async t => {
    const page = surface(t);
    page.write('<p>Pressione 120</p>');
    await page.lost();
    page.press('Torna alla bozza');
    page.write('<p>Pressione 180</p>');
    page.attach('referto.txt');
    page.net.documentsChanged = true;
    await page.register();
    assert.match(page.shown(), /già in scheda.*Pressione 120.*Non registrato.*Pressione 180.*Allegato · referto\.txt/u);
    assert.doesNotMatch(page.shown(), /già fra i documenti/u);
});

test('con l’avviso aperto un altro invio non scrive nulla', async t => {
    const page = surface(t);
    await page.corrected('<p>Pressione 120</p>', '<p>Pressione 180</p>');
    const { writes } = page.net;
    await page.submit();
    assert.equal(page.net.writes, writes);
    assert.match(page.shown(), /Non registrato Pressione 180/u);
});
