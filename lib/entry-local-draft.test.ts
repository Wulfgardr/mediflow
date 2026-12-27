import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createEntryLocalDraft, entryDraftToPersist, restoreEntryDraftDate, type EntryLocalDraft } from './entry-local-draft';
import { draftItemsEditState, draftItemsReducer } from './entry-surface/draft-items';
import { encryptData, decryptData } from './security/security';
const scope = { archive: 'synthetic-archive', user: 'synthetic-user', patient: 'synthetic-patient' };
const draft: EntryLocalDraft = { editState: 'dirty', dateSource: 'user', type: 'visit', setting: 'home', content: '<p>Bozza sintetica 757</p>', dictatedDraft: 'Da rivedere', entryDate: '2026-10-29T21:00' };
async function fixture() {
    const values = new Map<string, string>();
    const storage = { getItem: (key: string) => values.get(key) ?? null, setItem: (key: string, value: string) => values.set(key, value), removeItem: (key: string) => values.delete(key) };
    const key = await crypto.subtle.generateKey({ name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']);
    const cipher = { async sealLocalDraft(value: unknown) { const result = await encryptData(value, key); return `ENC:${result.iv}:${result.data}`; },
        async openLocalDraft(value: string) { const [, iv, data] = value.split(':'); return decryptData(data, iv, key); } };
    const locks = { request: async (_key: string, fn: () => unknown) => fn() } as LockManager;
    return { values, storage, cipher, locks, create: (binding = scope) => createEntryLocalDraft(binding, storage, cipher, locks) };
}
test('unregistered editor text survives disposal and reopening, encrypted and scoped to archive/user/patient', async () => {
    const f = await fixture(), first = f.create(); assert.equal(await first.read(), null); await first.save(draft); first.dispose();
    assert.doesNotMatch([...f.values.values()].join(''), /Bozza sintetica|Da rivedere/);
    assert.deepEqual(await f.create().read(), draft);
    for (const binding of [{ ...scope, user: 'other' }, { ...scope, patient: 'other' }, { ...scope, archive: 'other' }]) assert.equal(await f.create(binding).read(), null);
    const restored = f.create(); await restored.read(); await restored.save(null); assert.equal(await f.create().read(), null);
});
test('concurrent tab and corrupted ciphertext cannot overwrite the recoverable original', async () => {
    const f = await fixture(), a = f.create(), b = f.create(); await a.read(); await b.read(); await a.save(draft);
    await assert.rejects(b.save({ ...draft, content: 'Other tab' }), /altra|altr/u); assert.deepEqual(await f.create().read(), draft);
    const [key, value] = [...f.values][0]; f.values.set(key, value.slice(0, -4)+'AAAA');
    await assert.rejects(f.create().read()); assert.equal(f.values.get(key), value.slice(0, -4)+'AAAA');
});
test('untouched editor and default-date-only editor never create a draft', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    await owner.save({ ...draft, editState: 'pristine' });
    assert.equal(f.values.size, 0, 'Initial values never imply a user edit');
    const empty = { ...draft, type: 'visit' as const, setting: 'ambulatory' as const, content: '', dictatedDraft: '', dateSource: 'default' as const };
    await owner.save({ ...empty, editState: 'pristine' });
    assert.equal(f.values.size, 0);
    await owner.save({ ...empty, editState: 'dirty' });
    assert.equal(f.values.size, 0);
});
test('an unconfirmed attempt survives an emptied text and a reload', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    const entryAttempt = '3f1c2b4a-1d2e-4f30-9a1b-2c3d4e5f6a7b';
    const empty = { ...draft, type: 'visit' as const, setting: 'ambulatory' as const, content: '', dictatedDraft: '', dateSource: 'default' as const, entryAttempt };
    for (const editState of ['dirty', 'pristine'] as const) {
        await owner.save({ ...empty, editState });
        assert.equal((await f.create().read())?.entryAttempt, entryAttempt, editState);
    }
});
test('text recovers without freezing the default date; explicit date survives', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    await owner.save({ ...draft, editState: 'dirty', dateSource: 'default' });
    const recovered = await f.create().read();
    assert.equal(recovered?.content, draft.content);
    assert.equal(recovered?.entryDate, '');
    assert.equal(restoreEntryDraftDate(recovered!, '2026-10-30T10:00'), '2026-10-30T10:00');
    await owner.save({ ...draft, editState: 'dirty', dateSource: 'user' });
    const chosen = await f.create().read();
    assert.equal(restoreEntryDraftDate(chosen!, '2026-10-30T10:00'), draft.entryDate);
});

test('le date UTC con e senza millisecondi restano invariate e non si accettano giorni inesistenti', () => {
    const submitted = { ...draft, entryAttempt: crypto.randomUUID() };
    for (const entryDate of ['2026-02-01T10:00:00Z', '2026-02-01T10:00:00.000Z', '2026-02-01T10:00:00.491Z']) {
        const value = { ...submitted, entryDate };
        assert.deepEqual(entryDraftToPersist(value), value);
        assert.equal(restoreEntryDraftDate(value, '2026-02-02T10:00'), entryDate);
    }
    for (const entryDate of ['2026-02-29T10:00:00Z', '2026-04-31T10:00:00.000Z', '2026-02-01T24:00:00Z']) {
        assert.equal(restoreEntryDraftDate({ ...submitted, entryDate }, '2026-02-02T10:00'), '');
    }
});

test('the attempted date represents the same instant after travelling', async t => {
    const tz = process.env.TZ;
    t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
    process.env.TZ = 'Europe/Rome';
    const f = await fixture(), owner = f.create();
    await owner.read();
    await owner.save({ ...draft, entryDate: '2026-12-22T00:10', entryAttempt: crypto.randomUUID() });
    process.env.TZ = 'America/New_York';
    const value = restoreEntryDraftDate((await f.create().read())!, '2026-12-23T10:00');
    assert.equal(new Date(value).toISOString(), '2026-12-21T23:10:00.000Z');
});

test('a submitted visit keeps its default date across a later reopening', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    const submitted = { ...draft, dateSource: 'default' as const, entryAttempt: '3f1c2b4a-1d2e-4f30-9a1b-2c3d4e5f6a7b' };
    await owner.save(submitted);
    const reopened = f.create(), recovered = await reopened.read();
    assert.equal(restoreEntryDraftDate(recovered!, '2026-10-30T10:00'), new Date(draft.entryDate).toISOString());
    await reopened.save({ ...recovered!, entryDate: restoreEntryDraftDate(recovered!, '2026-10-30T10:00') });
    assert.equal(restoreEntryDraftDate((await f.create().read())!, '2026-10-31T10:00'), new Date(draft.entryDate).toISOString());
    assert.equal(restoreEntryDraftDate({ ...submitted, entryDate: '' }, '2026-10-30T10:00'), '');
    assert.equal(restoreEntryDraftDate({ ...submitted, entryDate: 'incompleta' }, '2026-10-30T10:00'), '');
});

test('il cambio dell’ora non sposta un tentativo al salvataggio della bozza cifrata', async t => {
    const tz = process.env.TZ;
    t.after(() => { if (tz === undefined) delete process.env.TZ; else process.env.TZ = tz; });
    process.env.TZ = 'Europe/Rome';
    const f = await fixture(), owner = f.create();
    await owner.read();
    const entryAttempt = crypto.randomUUID();
    assert.equal(await owner.save({ ...draft, entryDate: '2026-03-29T02:30', entryAttempt }), true);
    assert.deepEqual(await f.create().read(), { ...draft, entryDate: '', entryAttempt });
});

test('una bozza chiusa durante la cifratura non conferma la scrittura', async () => {
    const f = await fixture(), owner = f.create();
    const seal = f.cipher.sealLocalDraft;
    f.cipher.sealLocalDraft = async value => {
        const encrypted = await seal(value);
        owner.dispose();
        return encrypted;
    };
    assert.equal(await owner.save(draft), false);
    assert.equal(await f.create().read(), null);
});

test('explicit discard drains pending saves and retires the owner before later writes can restore the draft', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    const otherScope = f.create({ ...scope, patient: 'other' }); await otherScope.read(); await otherScope.save(draft);
    const pending = owner.save(draft);
    const discarded = owner.discard();
    const late = owner.save({ ...draft, content: 'Late autosave' });
    assert.deepEqual(await Promise.all([pending, discarded, late]), [true, false, false]);
    assert.equal(await f.create().read(), null);
    assert.deepEqual(await f.create({ ...scope, patient: 'other' }).read(), draft);
    assert.equal(await owner.save(draft), false);
    assert.equal(await f.create().read(), null);
});

test('failed explicit discard preserves the draft and can be retried after storage recovers', async () => {
    const f = await fixture(), owner = f.create(); await owner.read(); await owner.save(draft);
    const remove = f.storage.removeItem;
    f.storage.removeItem = () => { throw new Error('Synthetic storage failure'); };
    await assert.rejects(owner.discard(), /Synthetic storage failure/);
    assert.deepEqual(await f.create().read(), draft);
    f.storage.removeItem = remove;
    await owner.discard();
    assert.equal(await f.create().read(), null);
});

test('accepted items and dismissed proposals survive a reload; a malformed item refuses the whole draft', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    const items = [{ id: '3f1c2b4a-1d2e-4f30-9a1b-2c3d4e5f6a7b', kind: 'exemption' as const, included: false, label: 'Esenzione sintetica',
        portal: { portale: 'SGDT' as const, consultazione: '2026-12-01', riferimento: 'Sintetico' },
        code: 'SYN', description: 'Esenzione sintetica', catalogUpdatedAt: null, startDate: '2026-12-03', chip: 'exemption:SYN' }];
    const withItems = { ...draft, content: '', dictatedDraft: '', type: 'per_atti' as const, setting: 'ambulatory' as const, dateSource: 'default' as const, items, dismissed: ['drug:x'] };
    await owner.save(withItems);
    const restored = await f.create().read();
    assert.equal(restored?.type, 'per_atti');
    assert.deepEqual(restored?.items, items);
    assert.deepEqual(restored?.dismissed, ['drug:x']);
    const writer = f.create(); await writer.read();
    await writer.save({ ...withItems, items: [{ ...items[0], startDate: 'ieri' }] });
    await assert.rejects(f.create().read(), /Bozza non riconosciuta/u);
});

test('an item added before any text marks the draft and survives a reload', async () => {
    const f = await fixture(), owner = f.create(); await owner.read();
    const empty: EntryLocalDraft = { editState: 'pristine', dateSource: 'default', type: 'visit', setting: 'ambulatory', content: '', dictatedDraft: '', entryDate: '' };
    const item = { id: '5a2d1c3b-4e5f-4a6b-8c7d-9e0f1a2b3c4d', kind: 'exemption' as const, included: true, label: 'Esenzione sintetica',
        code: 'SYN', description: 'Esenzione sintetica', catalogUpdatedAt: null, startDate: '2026-12-03' };
    const action = { type: 'accept' as const, item };
    const elements = draftItemsReducer({ items: [], dismissed: [] }, action);
    const value: EntryLocalDraft = { ...empty, editState: draftItemsEditState(empty.editState, action), items: elements.items, dismissed: elements.dismissed };
    assert.equal(value.editState, 'dirty');
    assert.notEqual(entryDraftToPersist(value), null);
    await owner.save(value);
    assert.deepEqual((await f.create().read())?.items, [item]);
    assert.equal(draftItemsEditState('pristine', { type: 'restore', state: elements }), 'pristine');
});

test('a draft with a vaccination line recovers its follow-up from text without adding custom draft items', async () => {
    const { deriveVaccinationCheckups } = await import('./vaccination-line');
    const f = await fixture(), owner = f.create(); await owner.read();
    const value: EntryLocalDraft = {
        ...draft,
        content: '<p>Visita ambulatoriale.</p><p>Vaccinazione: herpes zoster; dose 1; richiamo dal 1/3/2027</p>',
    };
    await owner.save(value);
    const recovered = await f.create().read();
    assert.ok(recovered);
    assert.equal(recovered.items, undefined);
    const checkups = deriveVaccinationCheckups(recovered.content);
    assert.equal(checkups.length, 1);
    assert.equal(checkups[0]?.vaccine, 'herpes zoster');
    assert.equal(checkups[0]?.followUpDate, '2027-03-01');
});
