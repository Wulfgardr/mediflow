
import { createHash } from 'node:crypto';
import { AifaUpdateError, AifaReductionError, AifaCatalogConflictError, acquireAifaCatalogOperation } from './aifa-catalog-lock';
import { currentArchiveGeneration } from './security/archive-session-generation';
import { writeAuditEventInTransaction, type buildAuditWriteInputFromRequest } from './security/audit';
import { isWebAdminSession } from './security/server-auth-policy';
import type { ServerSession } from './security/server-session';
import { asc, eq, or, sql } from 'drizzle-orm';
import {
    AIFA_CATALOG_MANIFEST_SETTING_KEY,
    AIFA_CLEAR_CONFIRMATION,
    AIFA_LEGACY_REPLACE_CONFIRMATION,
    buildAifaCatalogManifest,
    normalizeAifaSearchText,
    parseAifaCsv,
    parseStoredAifaCatalogManifest,
    validateAifaManifestInput,
    type AifaCatalogManifest,
    type AifaCatalogManifestInput,
    AIFA_DOWNLOAD_URL,
} from './aifa-catalog';
import { AIFA_REMOTE_SETTING_KEY } from './aifa-catalog-source';
import { dbServer } from './db-server';
import {
    buildDrugPrefixSearchOrder,
    buildDrugPrefixSearchPredicate,
    buildDrugSearchPredicate,
    normalizeDrugSearchQuery,
} from './drug-search-query';
import { drugs, settings, users } from './schema';
import { DRUG_CATALOG_SOURCE_SETTING_KEY, parseStoredDrugCatalogManifest, type DrugCatalogActiveSource } from './drug-catalog-import';

const INSERT_BATCH_SIZE = 400;
const MAX_AIFA_CSV_BYTES = 100 * 1024 * 1024;

export type AifaCatalogStatus = {
    count: number;
    manifest: AifaCatalogManifest | null;
    state: 'ready' | 'unverified' | 'not-imported';
    /** Fonte dichiarata del catalogo caricato da file; assente per AIFA, descritto dal manifest. */
    source?: DrugCatalogActiveSource;
};

export type AifaCatalogImportResult = AifaCatalogStatus & {
    rejectedRecords: number;
    totalRecords: number;
};

export function readCatalogStatus(connection: Pick<typeof dbServer, 'select'>): AifaCatalogStatus {
    const countRow = connection.select({ total: sql<number>`count(*)` }).from(drugs).get();
    const manifestRow = connection.select({ value: settings.value }).from(settings)
        .where(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY)).get();
    const count = Number(countRow?.total || 0);
    const manifest = parseStoredAifaCatalogManifest(manifestRow?.value);
    const external = manifest ? null : parseStoredDrugCatalogManifest(connection.select({ value: settings.value }).from(settings)
        .where(eq(settings.key, DRUG_CATALOG_SOURCE_SETTING_KEY)).get()?.value);
    // `source` compare solo per i cataloghi caricati da file; per AIFA la fonte è il manifest.
    const source: DrugCatalogActiveSource | null = external
        ? { kind: 'file', agency: external.agency, codeSystem: external.codeSystem, version: external.version, date: external.date, rowCount: external.rowCount, sha256: external.sha256 }
        : null;
    return { count, manifest, state: count === 0 ? 'not-imported' : manifest || source ? 'ready' : 'unverified', ...(source ? { source } : {}) };
}

export async function getAifaCatalogStatus(): Promise<AifaCatalogStatus> {
    return dbServer.transaction(readCatalogStatus);
}

export function getAifaCatalogVersionedStatus(): AifaCatalogStatus & { snapshot: string } {
    return dbServer.transaction(tx => ({ ...readCatalogStatus(tx), snapshot: catalogSnapshot(tx) }));
}

/* Snapshot includes every stored drug field and the raw manifest, including legacy catalogs. */
export function catalogSnapshot(connection: Pick<typeof dbServer, 'select'>): string {
    const hash = createHash('sha256');
    for (const row of connection.select().from(drugs).orderBy(asc(drugs.aic)).all()) {
        hash.update(JSON.stringify(row)).update('\n');
    }
    const manifest = connection.select({ value: settings.value }).from(settings)
        .where(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY)).get();
    hash.update(JSON.stringify(manifest ?? null));
    // Assente sugli archivi con solo AIFA: lo snapshot già osservato resta identico.
    const external = connection.select({ value: settings.value }).from(settings)
        .where(eq(settings.key, DRUG_CATALOG_SOURCE_SETTING_KEY)).get();
    if (external) hash.update('\n').update(JSON.stringify(external));
    return hash.digest('hex');
}

/** Transazione IMMEDIATE del catalogo farmaci, per i writer di altre fonti nello stesso confine. */
export function runDrugCatalogTransaction(apply: (transaction: Parameters<Parameters<typeof dbServer.transaction>[0]>[0]) => void): void {
    dbServer.transaction(apply, { behavior: 'immediate' });
}

export function getAifaCatalogSnapshot(): string {
    return dbServer.transaction((transaction) => catalogSnapshot(transaction));
}

/* Strict structure check for automatic acquisition; manual parser behavior stays unchanged. */
function assertCompleteCsv(text: string): void {
    const delimiter = (text.split(/\r?\n/, 1)[0] || '').includes(';') ? ';' : ',';
    let mode: 'start' | 'plain' | 'quoted' | 'closed' = 'start';
    let fields = 1;
    let expected = 0;
    let populated = false;
    const fail = () => { throw new AifaUpdateError('Struttura CSV AIFA non valida', 422); };
    const endRecord = () => {
        if (populated) {
            if (!expected) expected = fields;
            else if (fields !== expected) fail();
        }
        fields = 1; populated = false; mode = 'start';
    };
    for (const char of text.replace(/^\uFEFF/, '')) {
        if (char === '\0') fail();
        if (mode === 'quoted') {
            if (char === '"') mode = 'closed';
            continue;
        }
        if (char === '"') {
            if (mode === 'closed') mode = 'quoted';
            else if (mode === 'start') mode = 'quoted';
            else fail();
            populated = true;
        } else if (char === delimiter) {
            fields++; mode = 'start'; populated = true;
        } else if (char === '\r' || char === '\n') {
            endRecord();
        } else {
            if (mode === 'closed') fail();
            mode = 'plain'; populated = true;
        }
    }
    if (mode === 'quoted') fail();
    endRecord();
}

export type AifaReplacementGuard = {
    snapshot: string;
    assertCurrent: () => void;
};

type AifaAuditInput = ReturnType<typeof buildAuditWriteInputFromRequest>;
export type AifaReplacementOptions = { audit?: AifaAuditInput; confirmedReduction?: string; expectedSnapshot?: string };
export const AIFA_MINIMUM_REPLACEMENT_RATIO = 0.9;

function systemAifaAudit(): AifaAuditInput {
    return { eventType: 'reference_data.aifa.updated', outcome: 'success', actorType: 'system', actorRef: 'local-catalog',
        subjectType: 'reference_data', subjectRef: 'aifa', sourceSurface: 'job', archiveGeneration: currentArchiveGeneration() };
}

export async function replaceAifaCatalog(
    file: File,
    manifestInput: AifaCatalogManifestInput,
    guard?: AifaReplacementGuard,
    options: AifaReplacementOptions = {},
): Promise<AifaCatalogImportResult> {
    const release = guard ? () => undefined : acquireAifaCatalogOperation();
    try {
        if (file.size < 1 || file.size > MAX_AIFA_CSV_BYTES) {
            throw new Error('File AIFA vuoto o superiore a 100 MB');
        }
        const validatedManifestInput = validateAifaManifestInput(manifestInput);
        const bytes = new Uint8Array(await file.arrayBuffer());
        const text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
        if (guard) assertCompleteCsv(text);
        const parsed = parseAifaCsv(text, true);
        if (guard && parsed.rejectedRecords > 0) {
            throw new AifaUpdateError('CSV AIFA contiene righe invalide: catalogo conservato', 422);
        }
        const manifest = buildAifaCatalogManifest(validatedManifestInput, {
            sha256: createHash('sha256').update(bytes).digest('hex'),
            fileName: file.name,
            rowCount: parsed.drugs.length,
        });

        dbServer.transaction((transaction) => {
            let currentSnapshot: string | undefined;
            if (guard) {
                guard.assertCurrent();
                currentSnapshot = catalogSnapshot(transaction);
                if (currentSnapshot !== guard.snapshot) {
                    throw new AifaUpdateError('Catalogo modificato durante il download: rileggi lo stato', 409);
                }
            }
            if (options.expectedSnapshot !== undefined) {
                currentSnapshot ??= catalogSnapshot(transaction);
                if (currentSnapshot !== options.expectedSnapshot) {
                    throw new AifaCatalogConflictError();
                }
            }
            const previous = parseStoredAifaCatalogManifest(transaction.select().from(settings)
                .where(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY)).get()?.value);
            const previousCount = Number(transaction.select({ total: sql<number>`count(*)` }).from(drugs).get()?.total ?? 0);
            const reduction = previousCount > 0 && parsed.drugs.length < previousCount * AIFA_MINIMUM_REPLACEMENT_RATIO;
            if (reduction || options.confirmedReduction !== undefined) {
                currentSnapshot ??= catalogSnapshot(transaction);
                const confirmation = `${currentSnapshot}:${manifest.sha256}`;
                if (options.confirmedReduction !== confirmation) {
                    if (reduction) throw new AifaReductionError(confirmation, previousCount, parsed.drugs.length);
                    throw new AifaUpdateError('Il file o il catalogo sono cambiati: rileggi lo stato e ripeti l’operazione', 409);
                }
            }
            transaction.delete(drugs).run();
            for (let offset = 0; offset < parsed.drugs.length; offset += INSERT_BATCH_SIZE) {
                transaction.insert(drugs).values(parsed.drugs.slice(offset, offset + INSERT_BATCH_SIZE)).run();
            }
            transaction.delete(settings).where(eq(settings.key, DRUG_CATALOG_SOURCE_SETTING_KEY)).run();
            transaction.insert(settings)
                .values({ key: AIFA_CATALOG_MANIFEST_SETTING_KEY, value: JSON.stringify(manifest) })
                .onConflictDoUpdate({
                    target: settings.key,
                    set: { value: JSON.stringify(manifest) },
                })
                .run();
            writeAuditEventInTransaction(transaction, { ...(options.audit ?? systemAifaAudit()),
                redactedMetadata: { ...options.audit?.redactedMetadata, aifaCatalog: {
                    mode: guard ? 'remote' : 'manual', before: previous, after: manifest, forcedReduction: reduction,
                } } });
            if (guard && manifest.sourceUrl === AIFA_DOWNLOAD_URL) {
                const remote = { etag: manifest.etag, lastModified: manifest.lastModified, contentLength: manifest.contentLength,
                    checkedAt: new Date().toISOString(), outcome: manifest.etag || manifest.lastModified ? 'unchanged' : 'unavailable' };
                transaction.insert(settings).values({ key: AIFA_REMOTE_SETTING_KEY, value: JSON.stringify(remote) })
                    .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(remote) } }).run();
            }
            guard?.assertCurrent();
        }, { behavior: 'immediate' });

        return {
            count: parsed.drugs.length,
            manifest,
            state: 'ready',
            rejectedRecords: parsed.rejectedRecords,
            totalRecords: parsed.totalRecords,
        };
    } finally { release(); }
}

export async function recordAifaCatalogRejection(audit: AifaAuditInput): Promise<void> {
    dbServer.transaction(tx => { writeAuditEventInTransaction(tx, audit); }, { behavior: 'immediate' });
}

export async function confirmAifaCatalogUnchanged(snapshot: string, assertCurrent: () => void, audit: AifaAuditInput) {
    dbServer.transaction(tx => {
        assertCurrent();
        if (catalogSnapshot(tx) !== snapshot) throw new AifaUpdateError('Catalogo modificato durante la verifica: rileggi lo stato', 409);
        const manifest = parseStoredAifaCatalogManifest(tx.select().from(settings).where(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY)).get()?.value);
        writeAuditEventInTransaction(tx, { ...audit, redactedMetadata: { ...audit.redactedMetadata,
            flags: [...(audit.redactedMetadata?.flags ?? []), 'not-modified'],
            aifaCatalog: { mode: 'remote', before: manifest, after: manifest, forcedReduction: false } } });
        const remote = { etag: manifest?.etag, lastModified: manifest?.lastModified, contentLength: manifest?.contentLength,
            checkedAt: new Date().toISOString(), outcome: 'unchanged' };
        tx.insert(settings).values({ key: AIFA_REMOTE_SETTING_KEY, value: JSON.stringify(remote) })
            .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(remote) } }).run();
        assertCurrent();
    }, { behavior: 'immediate' });
    const status = await getAifaCatalogStatus();
    return { ...status, rejectedRecords: 0, totalRecords: status.count, notModified: true };
}

export class AifaClearDeniedError extends AifaUpdateError {
    constructor() { super('Svuotamento del catalogo riservato all’amministratore', 403); }
}

export class AifaLegacyReplaceDeniedError extends AifaUpdateError {
    constructor() { super('Sostituzione del catalogo riservata all’amministratore', 403); }
}

export type AifaCatalogClearReceipt = {
    operation: 'aifa-catalog-clear';
    confirmation: typeof AIFA_CLEAR_CONFIRMATION;
    auditEventId: string;
    clearedAt: string;
    previousSnapshot: string;
    previousCount: number;
    previousState: AifaCatalogStatus['state'];
    previousManifestSha256: string | null;
    snapshot: string;
};

export type AifaCatalogClearResult = AifaCatalogStatus & { snapshot: string; receipt: AifaCatalogClearReceipt };

export type AifaLegacyReplaceReceipt = {
    operation: 'aifa-catalog-legacy-replace';
    confirmation: typeof AIFA_LEGACY_REPLACE_CONFIRMATION;
    auditEventId: string;
    replacedAt: string;
    previousSnapshot: string;
    previousCount: number;
    previousState: AifaCatalogStatus['state'];
    previousManifestSha256: string | null;
    count: number;
    snapshot: string;
};

export type AifaLegacyReplaceResult = AifaCatalogStatus & { snapshot: string; receipt: AifaLegacyReplaceReceipt };

type AifaAdminCommandInput = {
    session: ServerSession | null;
    expectedSnapshot: unknown;
    confirmation: unknown;
    audit: AifaAuditInput;
};

type AifaAdminCommandContext = {
    transaction: Parameters<Parameters<typeof dbServer.transaction>[0]>[0];
    previous: AifaCatalogStatus;
    expectedSnapshot: string;
};

/**
 * Shared boundary for every whole-catalog command that has no verified source file:
 * web administrator (role and name re-read inside the transaction), compare-and-swap on
 * the observed snapshot, explicit versioned confirmation, one audit row in the same
 * immediate transaction. Any failure leaves drugs and manifest untouched.
 */
function runAifaAdminCommand<T>(
    input: AifaAdminCommandInput,
    expectedConfirmation: string,
    deny: () => Error,
    apply: (context: AifaAdminCommandContext) => T,
): T {
    if (!isWebAdminSession(input.session)) throw deny();
    const session = input.session;
    if (typeof input.expectedSnapshot !== 'string' || !/^[a-f0-9]{64}$/.test(input.expectedSnapshot)) {
        throw new AifaUpdateError('Versione attesa AIFA non valida', 400);
    }
    if (input.confirmation !== expectedConfirmation) {
        throw new AifaUpdateError('Conferma dell’operazione AIFA assente o non valida', 400);
    }
    const expectedSnapshot = input.expectedSnapshot;
    const release = acquireAifaCatalogOperation();
    try {
        return dbServer.transaction((transaction) => {
            const user = transaction.select({ role: users.role, username: users.username }).from(users)
                .where(eq(users.id, session.userId)).get();
            if (!user || user.role !== 'admin' || user.username !== session.username) throw deny();
            if (catalogSnapshot(transaction) !== expectedSnapshot) throw new AifaCatalogConflictError();
            return apply({ transaction, previous: readCatalogStatus(transaction), expectedSnapshot });
        }, { behavior: 'immediate' });
    } finally { release(); }
}

/** The only explicit catalog clear (ADR 0125). */
export function clearAifaCatalogWithAuthority(input: AifaAdminCommandInput): AifaCatalogClearResult {
    return runAifaAdminCommand(input, AIFA_CLEAR_CONFIRMATION, () => new AifaClearDeniedError(), ({ transaction, previous, expectedSnapshot }) => {
        transaction.delete(drugs).run();
        transaction.delete(settings)
            .where(or(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY), eq(settings.key, DRUG_CATALOG_SOURCE_SETTING_KEY)))
            .run();
        const auditEventId = writeAuditEventInTransaction(transaction, { ...input.audit, outcome: 'success',
            redactedMetadata: { ...input.audit.redactedMetadata, counts: previous.count,
                flags: [...(input.audit.redactedMetadata?.flags ?? []), 'mode:clear'],
                aifaCatalog: { mode: 'clear', before: previous.manifest, after: null, forcedReduction: false } } });
        const snapshot = catalogSnapshot(transaction);
        return { ...readCatalogStatus(transaction), snapshot, receipt: {
            operation: 'aifa-catalog-clear', confirmation: AIFA_CLEAR_CONFIRMATION, auditEventId,
            clearedAt: new Date().toISOString(), previousSnapshot: expectedSnapshot, previousCount: previous.count,
            previousState: previous.state, previousManifestSha256: previous.manifest?.sha256 ?? null, snapshot,
        } };
    });
}

/**
 * Legacy whole-catalog replacement from POST /api/v1/drugs (WUL-802). The rows carry no
 * source file or hash, so the manifest is removed and the catalog becomes `unverified`;
 * it therefore needs the same authority as the clear, and its audit row is part of the write.
 */
export function replaceLegacyDrugCatalogWithAuthority(
    input: AifaAdminCommandInput & { items: readonly (typeof drugs.$inferInsert)[] },
): AifaLegacyReplaceResult {
    if (input.items.length === 0) throw new AifaUpdateError('Catalogo farmaci legacy vuoto', 400);
    const normalizedItems = input.items.map((item) => ({
        ...item,
        packagingSearch: item.packagingSearch ?? normalizeAifaSearchText(item.packaging || ''),
    }));
    return runAifaAdminCommand(input, AIFA_LEGACY_REPLACE_CONFIRMATION, () => new AifaLegacyReplaceDeniedError(),
        ({ transaction, previous, expectedSnapshot }) => {
            transaction.delete(drugs).run();
            for (let offset = 0; offset < normalizedItems.length; offset += INSERT_BATCH_SIZE) {
                transaction.insert(drugs).values(normalizedItems.slice(offset, offset + INSERT_BATCH_SIZE)).run();
            }
            transaction.delete(settings)
                .where(or(eq(settings.key, AIFA_CATALOG_MANIFEST_SETTING_KEY), eq(settings.key, DRUG_CATALOG_SOURCE_SETTING_KEY)))
                .run();
            const auditEventId = writeAuditEventInTransaction(transaction, { ...input.audit, outcome: 'success',
                redactedMetadata: { ...input.audit.redactedMetadata, counts: normalizedItems.length,
                    flags: [...(input.audit.redactedMetadata?.flags ?? []), 'mode:legacy-replace'],
                    aifaCatalog: { mode: 'legacy-replace', before: previous.manifest, after: null, forcedReduction: false } } });
            const snapshot = catalogSnapshot(transaction);
            const status = readCatalogStatus(transaction);
            return { ...status, snapshot, receipt: {
                operation: 'aifa-catalog-legacy-replace', confirmation: AIFA_LEGACY_REPLACE_CONFIRMATION, auditEventId,
                replacedAt: new Date().toISOString(), previousSnapshot: expectedSnapshot, previousCount: previous.count,
                previousState: previous.state, previousManifestSha256: previous.manifest?.sha256 ?? null,
                count: status.count, snapshot,
            } };
        });
}

export async function searchAifaCatalog(
    query: string,
    limit: number,
): Promise<{ rows: typeof drugs.$inferSelect[]; status: AifaCatalogStatus }> {
    const normalized = normalizeDrugSearchQuery(query);
    const status = await getAifaCatalogStatus();
    if (!normalized) return { rows: [], status };

    const isMultiToken = normalized.includes(' ');
    const rows = await dbServer.select()
        .from(drugs)
        .where(isMultiToken
            ? buildDrugSearchPredicate(normalized)
            : or(buildDrugPrefixSearchPredicate(normalized), eq(drugs.atc, normalized.toUpperCase())))
        .orderBy(
            ...(isMultiToken ? [] : [buildDrugPrefixSearchOrder(normalized)]),
            asc(drugs.name),
            asc(drugs.packaging),
        )
        .limit(limit);
    return { rows, status };
}
