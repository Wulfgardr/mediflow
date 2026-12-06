import { buildDossierStepEntriesRequest, type DossierStepEntriesRequest } from '../domain/documents/dossier-step-entries-contract';
import { fixtureStepMap, type StepEntriesFixtureName } from '../domain/documents/fixtures/dossier-step-entries-fixture';

export const SYNTHETIC_STEP_DOCUMENTS = Object.freeze(['referto-endocrinologia', 'dimissione-cardiologia', 'consulenza-pneumologia'] as const satisfies readonly StepEntriesFixtureName[]);
export type SyntheticStepDocument = typeof SYNTHETIC_STEP_DOCUMENTS[number];

export function isSyntheticStepDocument(value: unknown): value is SyntheticStepDocument {
    return typeof value === 'string' && (SYNTHETIC_STEP_DOCUMENTS as readonly string[]).includes(value);
}
export function syntheticStepSource(name: SyntheticStepDocument) {
    const map = fixtureStepMap(name);
    return Object.freeze({ map, currentSourceSha256: map.sourceSha256, documentType: 'Documento sintetico di prova', verifiedDocumentDate: null });
}

let registered: ReadonlySet<string> | undefined;
function registeredRequests(): ReadonlySet<string> {
    registered ??= new Set(SYNTHETIC_STEP_DOCUMENTS.flatMap((name) => {
        const source = syntheticStepSource(name);
        const built = buildDossierStepEntriesRequest(source.map, source);
        return built.kind === 'request' ? [JSON.stringify(built.request)] : [];
    }));
    return registered;
}

/** True only for a request equal, field by field and in every step, to the request built from one of the registered synthetic documents. */
export function isSyntheticStepRequest(request: DossierStepEntriesRequest): boolean {
    try { return registeredRequests().has(JSON.stringify(structuredClone(request))); } catch { return false; }
}
