import { fixtureSha256, fixtureStepMap, type StepEntriesFixtureName } from '../domain/documents/fixtures/dossier-step-entries-fixture';
import type { DossierStepMap } from '../domain/documents/dossier-step-map';

export const SYNTHETIC_STEP_DOCUMENTS = Object.freeze(['referto-endocrinologia', 'dimissione-cardiologia', 'consulenza-pneumologia'] as const satisfies readonly StepEntriesFixtureName[]);
export type SyntheticStepDocument = typeof SYNTHETIC_STEP_DOCUMENTS[number];
const SYNTHETIC_SHAS = new Set<string>(SYNTHETIC_STEP_DOCUMENTS.map((name) => fixtureSha256(name)));

export function isSyntheticStepDocument(value: unknown): value is SyntheticStepDocument {
    return typeof value === 'string' && (SYNTHETIC_STEP_DOCUMENTS as readonly string[]).includes(value);
}
export function isSyntheticStepSource(map: DossierStepMap): boolean {
    return map.kind !== 'unavailable' && SYNTHETIC_SHAS.has(map.sourceSha256)
        && SYNTHETIC_STEP_DOCUMENTS.some((name) => JSON.stringify(fixtureStepMap(name)) === JSON.stringify(map));
}
export function syntheticStepSource(name: SyntheticStepDocument) {
    const map = fixtureStepMap(name);
    return Object.freeze({ map, currentSourceSha256: map.sourceSha256, documentType: 'Documento sintetico di prova', verifiedDocumentDate: null });
}
