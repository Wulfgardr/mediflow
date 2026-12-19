import type { ClinicalCandidate, UnavailableScale } from '../clinical-entry-matcher';
import type { VisitDraft } from '../visit-commit-prepare';
import { readEncryptedList } from '../encrypted-list';

type ItemBase = { id: string; included: boolean; chip?: string; label: string };
export type DiagnosisItem = ItemBase & { kind: 'diagnosis'; code: string; description: string; canonicalUri: string; datasetSnapshotId: string };
export type TherapyItem = ItemBase & { kind: 'therapy'; reported?: boolean; aic: string; drugName: string; atc?: string; packaging?: string; catalogVersion: string; catalogSha256: string; dosage: string };
export type ExemptionItem = ItemBase & { kind: 'exemption'; code: string; description: string; catalogUpdatedAt: string | null; startDate: string };
export type ProstheticItem = ItemBase & { kind: 'prosthetic'; code: string; selection: { entryId: string; revision: string }; catalogDescription: string; clinicalReason: string };
export type SurfaceItem = DiagnosisItem | TherapyItem | ExemptionItem | ProstheticItem;
export type SurfaceItemKind = SurfaceItem['kind'];

export const ITEM_DESTINATION: Record<SurfaceItemKind, string> = {
    diagnosis: 'Problemi',
    therapy: 'Terapie',
    exemption: 'Esenzioni',
    prosthetic: 'Protesica',
};
export const ITEM_TAG: Record<SurfaceItemKind, string> = {
    diagnosis: 'Problema',
    therapy: 'Terapia',
    exemption: 'Esenzione',
    prosthetic: 'Presidio',
};

export function itemCode(item: SurfaceItem): string {
    if (item.kind === 'therapy') return item.atc ? `${item.atc} · AIC ${item.aic}` : `AIC ${item.aic}`;
    return item.code;
}

export type DraftItemsState = { items: SurfaceItem[]; dismissed: string[] };
export type DraftItemsAction =
    | { type: 'accept'; item: SurfaceItem }
    | { type: 'remove'; id: string }
    | { type: 'toggle'; id: string }
    | { type: 'dismiss'; chip: string }
    | { type: 'restore'; state: DraftItemsState }
    | { type: 'clear' };

function sameTarget(left: SurfaceItem, right: SurfaceItem) {
    if (left.kind !== right.kind) return false;
    switch (left.kind) {
        case 'diagnosis': return left.code === (right as DiagnosisItem).code;
        case 'exemption': return left.code === (right as ExemptionItem).code;
        case 'therapy': return left.aic === (right as TherapyItem).aic;
        case 'prosthetic': return left.selection.entryId === (right as ProstheticItem).selection.entryId;
    }
}

export function draftItemsReducer(state: DraftItemsState, action: DraftItemsAction): DraftItemsState {
    switch (action.type) {
        case 'accept':
            if (state.items.some(item => item.id === action.item.id || sameTarget(item, action.item))) return state;
            return { ...state, items: [...state.items, action.item] };
        case 'remove':
            return { ...state, items: state.items.filter(item => item.id !== action.id) };
        case 'toggle':
            return { ...state, items: state.items.map(item => item.id === action.id ? { ...item, included: !item.included } : item) };
        case 'dismiss':
            return state.dismissed.includes(action.chip) ? state : { ...state, dismissed: [...state.dismissed, action.chip] };
        case 'restore':
            return action.state;
        case 'clear':
            return { items: [], dismissed: [] };
    }
}

export function draftItemsEditState(current: 'pristine' | 'dirty', action: DraftItemsAction): 'pristine' | 'dirty' {
    return action.type === 'restore' ? current : 'dirty';
}

export type ChipAction = 'add-diagnosis' | 'add-exemption' | 'find-drug' | 'find-prosthetic' | 'find-diagnosis' | 'find-exemption' | 'open-scale' | 'none';
export type ChipState = 'proposal' | 'negated' | 'suspected' | 'accepted' | 'present' | 'missing' | 'unreadable';
export type SurfaceChip = {
    key: string;
    category: ClinicalCandidate['category'];
    label: string;
    code?: string;
    destination: string;
    note: string;
    state: ChipState;
    action: ChipAction;
    accessibleName: string;
    start: number;
    candidates: ClinicalCandidate[];
};
export type ExistingRecords = { diagnosisCodes: ReadonlySet<string> | null; therapyAtc: ReadonlySet<string>; exemptionCodes: ReadonlySet<string> | null };

function codesOf<T>(list: T[] | null, code: (item: T) => string | undefined): ReadonlySet<string> | null {
    return list && new Set(list.flatMap(item => { const value = code(item); return value ? [value] : []; }));
}

export function existingRecordsOf(patient: { diagnoses?: unknown; exemptions?: unknown } | undefined,
    activeTherapies: readonly { atc?: string }[]): ExistingRecords {
    return {
        diagnosisCodes: codesOf(readEncryptedList<{ code?: string }>(patient?.diagnoses), diagnosis => diagnosis.code),
        therapyAtc: new Set(activeTherapies.flatMap(therapy => therapy.atc ? [therapy.atc] : [])),
        exemptionCodes: codesOf(readEncryptedList<unknown>(patient?.exemptions), code => typeof code === 'string' ? code : undefined),
    };
}

const CATEGORY_DESTINATION: Record<ClinicalCandidate['category'], string> = {
    diagnosis: 'Problemi', drug: 'Terapie', exemption: 'Esenzioni', prosthetic: 'Protesica', scale: 'Scale',
};
const CATEGORY_NAME: Record<ClinicalCandidate['category'], string> = {
    diagnosis: 'ICD-11', drug: 'ATC', exemption: 'esenzione', prosthetic: 'nomenclatore', scale: 'scala',
};

export function chipKey(candidate: Pick<ClinicalCandidate, 'category' | 'catalogId'>) {
    return `${candidate.category}:${candidate.catalogId}`;
}

function mentionState(candidate: ClinicalCandidate): ChipState {
    if (candidate.mentions.some(mention => mention.context === 'mentioned')) return 'proposal';
    return candidate.mentions.some(mention => mention.context === 'suspected') ? 'suspected' : 'negated';
}

function prostheticGroups(candidates: ClinicalCandidate[], text: string) {
    const groups = new Map<string, ClinicalCandidate[]>();
    for (const candidate of candidates) {
        const term = text.slice(candidate.span.start, candidate.span.end).toLocaleLowerCase('it-IT');
        groups.set(term, [...groups.get(term) ?? [], candidate]);
    }
    return groups;
}

export function projectChips(text: string, matches: { candidates: ClinicalCandidate[]; unavailableScales: UnavailableScale[] },
    { items, dismissed }: DraftItemsState, existing: ExistingRecords): SurfaceChip[] {
    const accepted = new Set(items.map(item => item.chip).filter(Boolean));
    const hidden = new Set(dismissed);
    const chips: SurfaceChip[] = [];
    const push = (chip: SurfaceChip) => { if (!hidden.has(chip.key)) chips.push(chip); };
    for (const candidate of matches.candidates) {
        if (candidate.category === 'prosthetic') continue;
        const key = chipKey(candidate);
        const known = candidate.category === 'diagnosis' ? existing.diagnosisCodes
            : candidate.category === 'drug' ? existing.therapyAtc
                : candidate.category === 'exemption' ? existing.exemptionCodes : new Set<string>();
        const context = mentionState(candidate);
        const state: ChipState = accepted.has(key) ? 'accepted' : !known ? 'unreadable' : known.has(candidate.code) ? 'present' : context;
        const proposal = state === 'proposal';
        const action: ChipAction = state === 'accepted' || state === 'present' || state === 'unreadable' ? 'none'
            : candidate.category === 'scale' ? 'open-scale'
                : candidate.category === 'drug' ? 'find-drug'
                    : candidate.category === 'diagnosis' ? proposal ? 'add-diagnosis' : 'find-diagnosis'
                        : proposal ? 'add-exemption' : 'find-exemption';
        const destination = CATEGORY_DESTINATION[candidate.category];
        const note = state === 'accepted' ? 'nella bozza' : state === 'present' ? 'già nella scheda' : state === 'unreadable' ? 'scheda non leggibile'
            : state === 'negated' ? 'esclusa nel testo' : state === 'suspected' ? 'sospetta nel testo' : `→ ${destination}`;
        const verb = action === 'open-scale' ? 'apri la scala' : action === 'find-drug' ? 'scegli la confezione'
            : action === 'none' ? note : action.startsWith('find') ? 'cerca nel catalogo' : `aggiungi a ${destination}`;
        push({ key, category: candidate.category, label: candidate.label, code: candidate.code, destination, note, state, action,
            accessibleName: `Proposta: ${candidate.label}, ${CATEGORY_NAME[candidate.category]} ${candidate.code}, ${verb}`,
            start: candidate.span.start, candidates: [candidate] });
    }
    for (const [term, group] of prostheticGroups(matches.candidates.filter(candidate => candidate.category === 'prosthetic'), text)) {
        const key = `prosthetic:${term}`;
        const state: ChipState = group.some(candidate => accepted.has(chipKey(candidate)) || accepted.has(key)) ? 'accepted' : mentionState(group[0]);
        const label = text.slice(group[0].span.start, group[0].span.end);
        const count = group.length === 1 ? '1 voce nel nomenclatore' : `${group.length} voci nel nomenclatore`;
        push({ key, category: 'prosthetic', label, destination: 'Protesica', state, action: state === 'accepted' ? 'none' : 'find-prosthetic',
            note: state === 'accepted' ? 'nella bozza' : count,
            accessibleName: `Proposta: ${label}, ${count}, scegli la voce`, start: group[0].span.start, candidates: group });
    }
    for (const scale of matches.unavailableScales) {
        push({ key: `scale-missing:${scale.label}`, category: 'scale', label: scale.label, destination: 'Scale', state: 'missing', action: 'none',
            note: 'non nel catalogo delle scale', accessibleName: `${scale.label}: non nel catalogo delle scale`, start: scale.span.start, candidates: [] });
    }
    return chips.sort((left, right) => left.start - right.start);
}

export type VisitEntryInput = Pick<VisitDraft, 'entryAttempt' | 'patientId' | 'ambulatoryId' | 'expectedVersion' | 'entry'> & { attachmentIds?: string[] };

export function includedItems(items: readonly SurfaceItem[]) {
    return items.filter(item => item.included);
}

export function toVisitDraft(input: VisitEntryInput, items: readonly SurfaceItem[]): VisitDraft {
    const draftItems: VisitDraft['items'] = includedItems(items).map(item => {
        switch (item.kind) {
            case 'diagnosis':
                return { id: item.id, kind: item.kind, code: item.code, description: item.description, canonicalUri: item.canonicalUri, datasetSnapshotId: item.datasetSnapshotId };
            case 'therapy':
                return { id: item.id, kind: item.kind, aic: item.aic, drugName: item.drugName, catalogVersion: item.catalogVersion, catalogSha256: item.catalogSha256, dosage: item.dosage.trim(), ...(item.reported ? { reported: true } : {}) };
            case 'exemption':
                return { id: item.id, kind: item.kind, code: item.code, description: item.description, catalogUpdatedAt: item.catalogUpdatedAt, startDate: item.startDate };
            case 'prosthetic':
                return { id: item.id, kind: item.kind, selection: item.selection, catalogDescription: item.catalogDescription, clinicalReason: item.clinicalReason.trim() };
        }
    });
    const { attachmentIds, ...draft } = input;
    return { ...draft, ...(attachmentIds?.length ? { attachmentIds: [...attachmentIds] } : {}), items: draftItems };
}

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const str = (value: unknown, max = 4096): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;

function parseItem(value: unknown): SurfaceItem | null {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
    const item = value as Record<string, unknown>;
    if (!str(item.id) || !uuid.test(item.id) || typeof item.included !== 'boolean' || !str(item.label)
        || (item.chip !== undefined && !str(item.chip))) return null;
    switch (item.kind) {
        case 'diagnosis':
            return str(item.code) && str(item.description) && str(item.canonicalUri) && str(item.datasetSnapshotId) ? item as SurfaceItem : null;
        case 'therapy':
            return str(item.aic) && str(item.drugName) && str(item.catalogVersion) && str(item.catalogSha256) && typeof item.dosage === 'string'
                && (item.reported === undefined || typeof item.reported === 'boolean') && (item.atc === undefined || str(item.atc)) && (item.packaging === undefined || str(item.packaging)) ? item as SurfaceItem : null;
        case 'exemption':
            return str(item.code) && str(item.description) && (item.catalogUpdatedAt === null || str(item.catalogUpdatedAt))
                && str(item.startDate) && /^\d{4}-\d{2}-\d{2}$/u.test(item.startDate) ? item as SurfaceItem : null;
        case 'prosthetic': {
            const selection = item.selection as Record<string, unknown> | undefined;
            return str(item.code) && selection && str(selection.entryId) && str(selection.revision) && str(item.catalogDescription)
                && typeof item.clinicalReason === 'string' ? item as SurfaceItem : null;
        }
        default:
            return null;
    }
}

export function parseDraftItems(items: unknown, dismissed: unknown): DraftItemsState {
    const parsedItems = items === undefined ? [] : Array.isArray(items) && items.length <= 100 ? items.map(parseItem) : [null];
    const parsedDismissed = dismissed === undefined ? [] : Array.isArray(dismissed) && dismissed.length <= 500 && dismissed.every(value => str(value, 1024)) ? dismissed as string[] : null;
    if (parsedItems.some(item => item === null) || parsedDismissed === null) throw new Error('Bozza non riconosciuta.');
    return { items: parsedItems as SurfaceItem[], dismissed: parsedDismissed };
}
