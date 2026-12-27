import { isClinicalRichTextBlank } from './clinical-rich-text';
import { parseDraftItems, type SurfaceItem } from './entry-surface/draft-items';

export type EntryLocalDraft = {
    editState: 'pristine' | 'dirty';
    dateSource: 'default' | 'user';
    type: 'visit' | 'remote' | 'note' | 'per_atti';
    content: string;
    setting: 'ambulatory' | 'home';
    entryDate: string;
    dictatedDraft: string;
    sheetStep?: 'review';
    entryAttempt?: string;
    items?: SurfaceItem[];
    dismissed?: string[];
};
type Scope = { archive: string; user: string; patient: string };
type Cipher = { sealLocalDraft(value: unknown): Promise<string>; openLocalDraft(value: string): Promise<unknown> };

function blankVisit(draft: EntryLocalDraft) {
    return draft.type === 'visit' && draft.setting === 'ambulatory' && !draft.dictatedDraft.trim() && isClinicalRichTextBlank(draft.content);
}

export function entryTime(value: string) {
    const date = new Date(value), instant = date.toJSON() ?? '';
    const localTime = instant && new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 16);
    const invalidTime = ![localTime, instant, instant.replace(/\.000Z$/u, 'Z')].includes(value);
    return { localTime, invalidTime, instant: invalidTime ? '' : value === localTime ? instant : value };
}

export function entryDraftToPersist(draft: EntryLocalDraft | null): EntryLocalDraft | null {
    if (!draft) return null;
    if (draft.entryAttempt) return { ...draft, entryDate: entryTime(draft.entryDate).instant };
    if (draft.editState === 'pristine') return null;
    if (draft.dateSource === 'user') return draft;
    return !draft.items?.length && blankVisit(draft) ? null : { ...draft, entryDate: '' };
}

export function restoreEntryDraftDate(draft: EntryLocalDraft, defaultDate: string): string {
    if (draft.entryAttempt) return entryTime(draft.entryDate).instant;
    return draft.dateSource === 'user' ? draft.entryDate : defaultDate;
}

export function entryDraftStorageKey(scope: Scope) {
    return `mediflow:entry-draft:v1:${JSON.stringify(scope)}`;
}

export function createEntryLocalDraft(scope: Scope, storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>, cipher: Cipher, locks: LockManager) {
    const key = entryDraftStorageKey(scope);
    let observed: string | null = null, tail: Promise<unknown> = Promise.resolve(), disposed = false;
    const exclusive = async <T>(work: () => Promise<T>): Promise<T> => await locks.request(key, work) as T;
    const save = (draft: EntryLocalDraft | null, retire = false) => {
        const task = tail.then(() => exclusive(async () => {
            if (disposed) return false;
            if (storage.getItem(key) !== observed) throw new Error('La bozza è cambiata in un’altra scheda. Il testo resta in questa schermata.');
            const persisted = entryDraftToPersist(draft);
            const encrypted = persisted ? await cipher.sealLocalDraft({ scope, draft: persisted }) : null;
            if (disposed) return false;
            if (encrypted === null) storage.removeItem(key); else storage.setItem(key, encrypted);
            observed = encrypted;
            if (retire) disposed = true;
            return encrypted !== null;
        }));
        tail = task.catch(() => {});
        return task;
    };
    return {
        async read(): Promise<EntryLocalDraft | null> {
            observed = storage.getItem(key);
            if (!observed) return null;
            const envelope = await cipher.openLocalDraft(observed) as { scope: Scope; draft: EntryLocalDraft };
            if (JSON.stringify(envelope.scope) !== JSON.stringify(scope) || !envelope.draft
                || !['visit', 'remote', 'note', 'per_atti'].includes(envelope.draft.type)
                || !['ambulatory', 'home'].includes(envelope.draft.setting)
                || !['content', 'entryDate', 'dictatedDraft'].every(field => typeof envelope.draft[field as keyof EntryLocalDraft] === 'string')) {
                throw new Error('Bozza non riconosciuta.');
            }
            parseDraftItems(envelope.draft.items, envelope.draft.dismissed);
            const draft = envelope.draft;
            if (draft.editState === undefined && draft.dateSource === undefined) {
                if (blankVisit(draft)) return null;
                return { ...draft, editState: 'dirty', dateSource: 'user' };
            }
            if (!['pristine', 'dirty'].includes(draft.editState) || !['default', 'user'].includes(draft.dateSource)) {
                throw new Error('Bozza non riconosciuta.');
            }
            return entryDraftToPersist(draft);
        },
        save,
        discard: () => save(null, true),
        dispose() { disposed = true; },
    };
}
