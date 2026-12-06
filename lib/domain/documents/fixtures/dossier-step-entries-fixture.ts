import { createHash } from 'node:crypto';
import documents from './dossier-step-entries-documents.json' with { type: 'json' };
import {
    DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA,
    type DossierStepEntriesResponse, type DossierStepEntry,
} from '../dossier-step-entries-contract';
import { dossierPagedMap, dossierStepId, type DossierStepMap } from '../dossier-step-map';

export type StepEntriesFixtureName = keyof typeof documents.documents;

export function fixtureSha256(name: StepEntriesFixtureName, revision = 0): string {
    return createHash('sha256').update(JSON.stringify({ name, revision, pages: documents.documents[name].pages })).digest('hex');
}

export function fixtureStepMap(name: StepEntriesFixtureName, revision = 0): DossierStepMap {
    const sha = fixtureSha256(name, revision);
    return dossierPagedMap(sha, documents.documents[name].pages.map((texts, index) => ({
        page: index + 1,
        status: 'unlocated' as const,
        steps: texts.map((text, ordinal) => ({ id: dossierStepId(sha, index + 1, ordinal + 1), text, bounds: null })),
    })));
}

export function withStepText(map: DossierStepMap, page: number, ordinal: number, text: string): DossierStepMap {
    if (map.kind !== 'paged') return map;
    return { ...map, pages: map.pages.map((item) => item.page !== page ? item
        : { ...item, steps: item.steps.map((step, index) => index === ordinal - 1 ? { ...step, text } : step) }) };
}

export function fixtureText(name: StepEntriesFixtureName): { text: string; units: { index: number; kind: 'page'; start: number; end: number }[] } {
    let text = '';
    const units = documents.documents[name].pages.map((texts, index) => {
        const start = text.length;
        text += `## Pagina ${index + 1}\n${texts.join('\n')}\n`;
        return { index: index + 1, kind: 'page' as const, start, end: text.length };
    });
    return { text, units };
}

export function entry(overrides: Partial<DossierStepEntry> & Pick<DossierStepEntry, 'kind' | 'concept' | 'status' | 'steps'>): DossierStepEntry {
    return { subject: 'patient', reportedBy: 'physician', eventDate: '', dose: '', ...overrides };
}

export function response(entries: readonly DossierStepEntry[], documentDate = ''): DossierStepEntriesResponse {
    return { schemaVersion: DOSSIER_STEP_ENTRIES_RESPONSE_SCHEMA, abstention: 'none', documentDate, entries };
}
