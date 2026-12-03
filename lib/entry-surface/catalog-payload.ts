import { createClinicalEntryIndex, type ClinicalCatalogs, type ClinicalEntryIndex } from '../clinical-entry-matcher';

export type ClinicalEntryCatalogPayload = {
    diagnoses: { code: string; uri: string; title: string }[];
    diagnosisSnapshot: string | null;
    drugs: { aic: string; name: string; activePrinciple: string | null; atc: string | null }[];
    drugCatalog: { version: string; sha256: string } | null;
    prosthetics: { id: string; code: string; codeSystem: string; description: string }[];
    prostheticsRevision: string;
    exemptions: { code: string; description: string; updatedAt: string | null }[];
    scales: { id: string; title: string }[];
};

export type ClinicalEntryCatalog = {
    index: ClinicalEntryIndex;
    payload: ClinicalEntryCatalogPayload;
    diagnosis(code: string): ClinicalEntryCatalogPayload['diagnoses'][number] | undefined;
    exemption(code: string): ClinicalEntryCatalogPayload['exemptions'][number] | undefined;
    prosthetic(id: string): ClinicalEntryCatalogPayload['prosthetics'][number] | undefined;
};

const text = (value: unknown, max = 4096): value is string => typeof value === 'string' && value.length > 0 && value.length <= max;
const nullableText = (value: unknown) => value === null || text(value);
const list = (value: unknown, max: number): value is Record<string, unknown>[] =>
    Array.isArray(value) && value.length <= max && value.every(row => row !== null && typeof row === 'object' && !Array.isArray(row));

export function parseClinicalEntryCatalogPayload(value: unknown): ClinicalEntryCatalogPayload {
    const payload = value as Partial<Record<keyof ClinicalEntryCatalogPayload, unknown>> | null;
    const drugCatalog = payload?.drugCatalog as Record<string, unknown> | null | undefined;
    if (!payload || typeof payload !== 'object'
        || !list(payload.diagnoses, 10_000) || !payload.diagnoses.every(row => text(row.code) && text(row.uri) && text(row.title))
        || !(payload.diagnosisSnapshot === null || (typeof payload.diagnosisSnapshot === 'string' && /^sha256:[a-f0-9]{64}$/u.test(payload.diagnosisSnapshot)))
        || !list(payload.drugs, 500_000) || !payload.drugs.every(row => text(row.aic) && text(row.name) && nullableText(row.activePrinciple) && nullableText(row.atc))
        || !(drugCatalog === null || (drugCatalog && text(drugCatalog.version) && typeof drugCatalog.sha256 === 'string' && /^[a-f0-9]{64}$/u.test(drugCatalog.sha256)))
        || !list(payload.prosthetics, 100_000) || !payload.prosthetics.every(row => text(row.id) && text(row.code) && text(row.codeSystem) && text(row.description))
        || typeof payload.prostheticsRevision !== 'string'
        || !list(payload.exemptions, 100_000) || !payload.exemptions.every(row => text(row.code) && text(row.description) && (row.updatedAt === null || text(row.updatedAt)))
        || !list(payload.scales, 1_000) || !payload.scales.every(row => text(row.id) && text(row.title))) {
        throw new Error('Cataloghi locali non riconosciuti.');
    }
    return payload as ClinicalEntryCatalogPayload;
}

export function clinicalCatalogsFromPayload(payload: ClinicalEntryCatalogPayload): ClinicalCatalogs {
    return {
        diagnoses: payload.diagnoses,
        drugs: payload.drugs,
        prosthetics: payload.prosthetics,
        exemptions: payload.exemptions,
        scales: payload.scales,
    };
}

export function buildClinicalEntryCatalog(payload: ClinicalEntryCatalogPayload): ClinicalEntryCatalog {
    const diagnoses = new Map(payload.diagnoses.map(row => [row.code, row]));
    const exemptions = new Map(payload.exemptions.map(row => [row.code, row]));
    const prosthetics = new Map(payload.prosthetics.map(row => [row.id, row]));
    return {
        index: createClinicalEntryIndex(clinicalCatalogsFromPayload(payload)),
        payload,
        diagnosis: code => diagnoses.get(code),
        exemption: code => exemptions.get(code),
        prosthetic: id => prosthetics.get(id),
    };
}
