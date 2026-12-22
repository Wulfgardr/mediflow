import 'server-only';
import { assertFunctionAvailableInRelease } from '../ai-function-availability';
import { FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY, nextFunctionModelConfigurationGeneration, readFunctionModelConfigurationGeneration } from '../ai-providers/fabric/function-model-configuration-generation';
/* named setting, default OFF; no bearer capabilities are persisted. */
import * as owner from '../security/web-auth-lifecycle-owner-adapter';
import { createHash } from 'node:crypto';
import { FUNCTION_MODEL_IDS, FUNCTION_SWITCH_KEYS, isFunctionModelId, type FunctionModelId } from '../ai-providers/fabric/function-model-preferences';
import { ProductError } from './product-contract';
import { storedPolicy } from './ordinary-wire';
import type { ModelEffort } from '../chatgpt-execution/execution-contract';
export const ORDINARY_CLOUD_SETTINGS_KEY = 'ai.fabric.chatgptOrdinary';
const PERMISSION_GENERATION_KEY = 'ai.fabric.chatgptOrdinaryGeneration';
export type OrdinaryPreference = Readonly<{ use: 'local' | 'chatgpt_subscription'; model: string | null; effort: ModelEffort | null }>;
type Stored = Readonly<{ schema: 'mediflow.chatgpt-ordinary-settings.v1'; enabled: boolean; retention: 'chatgpt_service_terms_apply';
    preferences: Readonly<Record<FunctionModelId, OrdinaryPreference>> }>;
export type OrdinaryCloudSettings = Stored & Readonly<{ revision: string; lanes: Readonly<Record<FunctionModelId, string | undefined>> }>;
const hash = (text: string) => 'sha256_' + createHash('sha256').update(text, 'utf8').digest('hex');
const revisionOf = (stored: Stored, configuration: string | undefined, permission: string | undefined) =>
    hash(JSON.stringify([stored, readFunctionModelConfigurationGeneration(configuration), readFunctionModelConfigurationGeneration(permission)]));
export function parseOrdinaryStoredSettings(raw?: string): Stored {
    if (raw === undefined) return Object.freeze({ schema: 'mediflow.chatgpt-ordinary-settings.v1', enabled: false, retention: 'chatgpt_service_terms_apply',
        preferences: Object.freeze(Object.fromEntries(FUNCTION_MODEL_IDS.map(id => [id, Object.freeze({ use: 'local', model: null, effort: null })]))) as Stored['preferences'] });
    if (raw.length > 8192) throw new ProductError('invalid_request');
    const parsed = storedPolicy.safeParse(JSON.parse(raw));
    if (!parsed.success) throw new ProductError('invalid_request');
    return parsed.data;
}
async function database() {
    const [{ dbServer, runDbServerImmediateTransaction }, { settings }, orm] = await Promise.all([import('../db-server'), import('../schema'), import('drizzle-orm')]);
    return { dbServer, runDbServerImmediateTransaction, settings, ...orm };
}
function readConfiguration({ dbServer, settings, inArray }: Awaited<ReturnType<typeof database>>) {
    const rows = dbServer.select({ key: settings.key, value: settings.value }).from(settings)
        .where(inArray(settings.key, [ORDINARY_CLOUD_SETTINGS_KEY, PERMISSION_GENERATION_KEY, FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY, ...Object.values(FUNCTION_SWITCH_KEYS)])).all();
    const values = Object.fromEntries(rows.map((row: { key: string; value: string }) => [row.key, row.value]));
    const stored = parseOrdinaryStoredSettings(values[ORDINARY_CLOUD_SETTINGS_KEY]);
    const generation = readFunctionModelConfigurationGeneration(values[FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY]);
    const snapshot: OrdinaryCloudSettings = Object.freeze({ ...stored, revision: revisionOf(stored, generation, values[PERMISSION_GENERATION_KEY]),
        lanes: Object.freeze(Object.fromEntries(FUNCTION_MODEL_IDS.map(id => [id, values[FUNCTION_SWITCH_KEYS[id]]]))) as OrdinaryCloudSettings['lanes'] });
    return { snapshot, generation };
}
export async function readOrdinaryCloudSettings(): Promise<OrdinaryCloudSettings> {
    return readConfiguration(await database()).snapshot;
}
/** Owned attempt binding; saved model defaults do not change an existing choice. */
export async function captureOrdinarySettings(functionId: FunctionModelId) {
    const connection = await database();
    const initial = readConfiguration(connection);
    let active = true;
    return Object.freeze({ settings: initial.snapshot, isCurrent(): boolean {
        if (!active) return false;
        try {
            const current = readConfiguration(connection);
            active = current.generation === initial.generation && current.snapshot.enabled
                && current.snapshot.lanes[functionId] === initial.snapshot.lanes[functionId];
        } catch { active = false; }
        return active;
    } });
}
/** Caller is the authenticated named HTTP controller. It must retain the original
 * resource use across this await, then commit its response. No generic settings writer. */
export async function writeOrdinaryCloudSettings(session: owner.WebSessionProjection, expectedRevision: string, change: Readonly<{ enabled?: boolean; preference?: Readonly<{ functionId: FunctionModelId; value: OrdinaryPreference }> }>, signal?: AbortSignal): Promise<void> {
    if (change.preference) assertFunctionAvailableInRelease(change.preference.functionId);
    const port = owner.mintResourcePort(session);

    if (!port) throw new ProductError('session_expired');
    try {
    if (signal?.aborted) throw new ProductError('revoked');
    const { dbServer, settings, eq, runDbServerImmediateTransaction } = await database();
    if (signal?.aborted) throw new ProductError('revoked');
    runDbServerImmediateTransaction(() => {
        const use = owner.beginResourceUse(port);
        if (!use) throw new ProductError('session_expired');
        try {
        const row = dbServer.select({ value: settings.value }).from(settings).where(eq(settings.key, ORDINARY_CLOUD_SETTINGS_KEY)).get();
        const before = parseOrdinaryStoredSettings(row?.value);
        const generation = (key: string) => dbServer.select({ value: settings.value }).from(settings).where(eq(settings.key, key)).get()?.value;
        const permission = generation(PERMISSION_GENERATION_KEY);
        if (revisionOf(before, generation(FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY), permission) !== expectedRevision) throw new ProductError('consent_stale');
        if (change.preference && !isFunctionModelId(change.preference.functionId)) throw new ProductError('invalid_request');
        const after = parseOrdinaryStoredSettings(JSON.stringify({ ...before, ...(change.enabled === undefined ? {} : { enabled: change.enabled }),
            preferences: change.preference ? { ...before.preferences, [change.preference.functionId]: change.preference.value } : before.preferences }));
        let valid = false;
        if (signal?.aborted || !owner.withCurrentResourceBinding(use, () => { valid = !signal?.aborted; }) || !valid || !owner.commitResourceUse(use)) throw new ProductError('session_expired');
        // No await from the authenticated commit through the immediate transaction.
        dbServer.insert(settings).values({ key: ORDINARY_CLOUD_SETTINGS_KEY, value: JSON.stringify(after) })
            .onConflictDoUpdate({ target: settings.key, set: { value: JSON.stringify(after) } }).run();
        if (after.enabled !== before.enabled) {
            const next = nextFunctionModelConfigurationGeneration(permission);
            dbServer.insert(settings).values({ key: PERMISSION_GENERATION_KEY, value: next })
                .onConflictDoUpdate({ target: settings.key, set: { value: next } }).run();
        }
        } finally { owner.abortResourceUse(use); }
    });
    } finally { owner.releaseResourcePort(port); }
}
