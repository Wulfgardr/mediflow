import { z } from 'zod';
import { MAX_EVIDENCE, MAX_PROPOSALS } from '../../packages/aip/src/desktop-chat-channel';
import { describeFact } from './fact-label';
import type { readDesktopSection } from './read-sections';
import type { openDesktopChatTab } from './release-owner';

type Binding = ReturnType<ReturnType<typeof openDesktopChatTab>['bind']>;
export type DesktopDraft = NonNullable<ReturnType<Binding['web']['resolveReturn']>>;
export type CatalogLabel = (system: 'ATC' | 'ICD-11', code: string) => string | null;

export const DESKTOP_CHECKUP_TITLE = 'Controllo';
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/u);
const name = z.string().trim().min(1).max(256);
const local = z.string().min(1).max(256);
export const desktopProposalOriginSchema = z.strictObject({
    channel: z.literal('desktop_chat'), basis: z.enum(['chart', 'model']), sourceId: local, sourceRevision: local,
    evidence: z.array(z.string().min(1).max(256)).max(MAX_EVIDENCE),
}).refine(value => (value.basis === 'chart') === value.evidence.length > 0);
const origin = desktopProposalOriginSchema;
export type DesktopProposalOrigin = z.infer<typeof origin>;

export const desktopProposalItem = z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('therapy'), origin, values: z.strictObject({ drugName: name, atc: z.string().regex(/^[A-Z][0-9]{2}[A-Z]{2}[0-9]{2}$/u),
        dosage: z.string().regex(/^\d+(?:\.\d{1,3})? (?:mg|g|ug|mL|\[iU\])$/u), status: z.literal('active'), startDate: day }) }),
    z.strictObject({ kind: z.literal('checkup'), origin, values: z.strictObject({ title: name, date: day }) }),
    z.strictObject({ kind: z.literal('diagnosis'), origin, values: z.strictObject({ description: name,
        code: z.string().regex(/^[A-Z0-9]{4}(?:\.[A-Z0-9]{1,3})?$/u), system: z.literal('ICD-11'), date: day }) }),
]);
export type DesktopProposalItem = z.infer<typeof desktopProposalItem>;

const isoDay = (value: number) => new Date(value * 86_400_000).toISOString().slice(0, 10);

export function composeDesktopProposals(draft: DesktopDraft, source: ReturnType<typeof readDesktopSection>,
    referenceDay: number, label: CatalogLabel): DesktopProposalItem[] {
    const unavailable = (): never => { throw new Error('deposit_unavailable'); };
    if (draft.proposals.length > MAX_PROPOSALS || (draft.proposals.length && draft.action !== 'finish')) return unavailable();
    const facts = new Map(source.segments.flatMap(segment => segment.kind === 'patient_fact' ? [[segment.factId, segment] as const] : []));
    const seen = new Set<string>();
    return draft.proposals.map(proposed => {
        const identity = JSON.stringify({ ...proposed, evidence: null });
        if (seen.has(identity)) return unavailable();
        seen.add(identity);
        const cited = proposed.evidence.map(factId => {
            const segment = facts.get(factId);
            if (!segment || segment.subjectId !== draft.selection.patientId) return unavailable();
            return describeFact(segment.value) + ' · ' + isoDay(referenceDay + segment.dayOffset);
        });
        const from = { channel: 'desktop_chat' as const, basis: cited.length ? 'chart' as const : 'model' as const,
            sourceId: draft.sourceId, sourceRevision: draft.sourceRevision, evidence: cited };
        const today = isoDay(referenceDay);
        switch (proposed.type) {
            case 'therapy': return desktopProposalItem.parse({ kind: 'therapy', origin: from, values: {
                drugName: label('ATC', proposed.atc) ?? unavailable(), atc: proposed.atc,
                dosage: proposed.dose + ' ' + proposed.unit, status: 'active', startDate: today } });
            case 'checkup': return desktopProposalItem.parse({ kind: 'checkup', origin: from, values: {
                title: DESKTOP_CHECKUP_TITLE, date: isoDay(referenceDay + proposed.dayOffset) } });
            case 'diagnosis': return desktopProposalItem.parse({ kind: 'diagnosis', origin: from, values: {
                description: label('ICD-11', proposed.icd11) ?? unavailable(), code: proposed.icd11, system: 'ICD-11', date: today } });
        }
    });
}
