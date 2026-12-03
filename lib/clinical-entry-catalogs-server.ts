import 'server-only';
import { asc, sql } from 'drizzle-orm';
import { dbServer } from './db-server';
import { drugs, exemptions } from './schema';
import { readCatalogStatus } from './aifa-catalog-server';
import { getWhoCatalogStore, whoCatalogEnabled } from './reference-data/icd11-embedded-production';
import { ICD11_ITALIAN_LEXICON } from './reference-data/icd11-italian-lexicon';
import { createProstheticsCatalog } from './reference-data/prosthetics-catalog-service';
import { readScaleCatalog } from './scale-catalog';
import { genericDeviceNames } from './clinical-entry-index';
import type { ClinicalEntryCatalogPayload } from './entry-surface/catalog-payload';

function readDiagnoses(): Pick<ClinicalEntryCatalogPayload, 'diagnoses' | 'diagnosisSnapshot'> {
    if (!whoCatalogEnabled()) return { diagnoses: [], diagnosisSnapshot: null };
    const store = getWhoCatalogStore();
    const status = store.status();
    if (status.state !== 'ready' || !status.manifest) return { diagnoses: [], diagnosisSnapshot: null };
    const codes = [...new Set(ICD11_ITALIAN_LEXICON.map(([code]) => code))];
    const diagnoses = codes.flatMap(code => {
        const row = store.findCode(code);
        return row && row.code === code ? [{ code: row.code, uri: row.uri, title: row.title }] : [];
    });
    return { diagnoses, diagnosisSnapshot: 'sha256:' + status.manifest.sha256 };
}

function readDrugs(): Pick<ClinicalEntryCatalogPayload, 'drugs' | 'drugCatalog'> {
    return dbServer.transaction(tx => {
        const status = readCatalogStatus(tx);
        const manifest = status.manifest ?? status.source;
        const rows = tx.select({ aic: sql<string>`min(${drugs.aic})`, name: drugs.name, activePrinciple: drugs.activePrinciple, atc: drugs.atc })
            .from(drugs).groupBy(drugs.name, drugs.activePrinciple, drugs.atc).orderBy(asc(drugs.name)).all();
        return {
            drugs: rows.map(row => ({ aic: row.aic, name: row.name, activePrinciple: row.activePrinciple || null, atc: row.atc || null })),
            drugCatalog: manifest ? { version: manifest.version, sha256: manifest.sha256 } : null,
        };
    });
}

function readProsthetics(): Pick<ClinicalEntryCatalogPayload, 'prosthetics' | 'prostheticsRevision'> {
    const catalog = createProstheticsCatalog(dbServer.$client).entries();
    return {
        prosthetics: catalog.entries.filter(entry => genericDeviceNames(entry.description))
            .map(({ id, code, codeSystem, description }) => ({ id, code, codeSystem, description })),
        prostheticsRevision: catalog.revision,
    };
}

export function readClinicalEntryCatalogs(): ClinicalEntryCatalogPayload {
    const exemptionRows = dbServer.select({ code: exemptions.code, description: exemptions.description, updatedAt: exemptions.updatedAt })
        .from(exemptions).orderBy(asc(exemptions.code)).all();
    return {
        ...readDiagnoses(),
        ...readDrugs(),
        ...readProsthetics(),
        exemptions: exemptionRows.map(row => ({ code: row.code, description: row.description, updatedAt: row.updatedAt?.toISOString() ?? null })),
        scales: readScaleCatalog().scales.map(({ id, title }) => ({ id, title })),
    };
}
