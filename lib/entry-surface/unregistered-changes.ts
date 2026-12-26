import { z } from 'zod';
import type { ClinicalEntry } from '../db';
import type { EntryLocalDraft } from '../entry-local-draft';
import type { VisitDraft } from '../visit-commit-prepare';
import { assessment } from '../visit-assessment';
import { ITEM_TAG } from './draft-items';

type VisitPortals = NonNullable<VisitDraft['assessment']>['portals'];
const visitItems = z.array(z.looseObject({ id: z.string(), kind: z.enum(['diagnosis', 'therapy', 'exemption', 'prosthetic']) })).default([]);
const storedVisit = z.object({ assessment: assessment.optional(), visitItems });
export type RegisteredVisit = { entry: ClinicalEntry; pending: string[]; textPending: boolean; missing?: true };

function itemRows(items: z.output<typeof visitItems>, portals: VisitPortals = []) {
    return new Map(items.map(item => {
        const portal = portals.find(({ itemId }) => itemId === item.id);
        const name = `${ITEM_TAG[item.kind]} · ${String(item.description ?? item.drugName ?? item.catalogDescription)}`;
        return [item.id, { name, value: JSON.stringify([{ ...item, sourceEntryId: undefined }, portal?.portale, portal?.consultazione, portal?.riferimento.trim()]) }];
    }));
}

export function unregisteredChanges(entry: ClinicalEntry, draft: {
    type: EntryLocalDraft['type']; setting: string; date: string | null; items: VisitDraft['items']; portals: VisitPortals;
    files: { id: string | undefined; name: string }[]; uploads: ReadonlyMap<string, string>; documents: readonly { id: string; name: string }[] | undefined;
}): string[] {
    const visit = storedVisit.safeParse(entry.metadata ?? {}).data;
    const type = visit?.assessment?.mode === 'per_atti' ? 'per_atti' : entry.type;
    const stored = itemRows(visit?.visitItems ?? [], visit?.assessment?.portals), wanted = itemRows(visitItems.parse(draft.items), draft.portals);
    const attached = Array.isArray(entry.attachments) ? entry.attachments : [];
    const attachedNames = draft.documents?.filter(({ id }) => attached.includes(id)).map(({ name }) => name);
    return [
        ...(type !== draft.type ? ['Tipo di voce'] : []),
        ...(draft.type !== 'per_atti' && entry.setting !== draft.setting ? ['Luogo'] : []),
        ...(draft.date && new Date(entry.date).getTime() !== new Date(draft.date).getTime() ? ['Data e ora'] : []),
        ...[...wanted].filter(([id, { value }]) => stored.get(id)?.value !== value)
            .map(([id, { name }]) => stored.has(id) ? `Modifica di ${name}` : name),
        ...[...stored].filter(([id]) => !wanted.has(id)).map(([, { name }]) => `Rimozione di ${name}`),
        ...draft.files.filter(({ id }) => !id || !attached.includes(id)).map(({ id, name }) => `Allegato · ${name}${id ? ', già fra i documenti ma non collegato alla voce' : attachedNames?.includes(name) ? ', un file con questo nome è già nella voce' : ''}`),
        ...attached.filter(id => draft.uploads.has(id) && !draft.files.some(file => file.id === id))
            .map(id => `Rimozione di Allegato · ${draft.uploads.get(id)}`),
    ];
}
