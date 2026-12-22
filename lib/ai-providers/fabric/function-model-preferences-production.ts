import 'server-only';
import { inArray } from 'drizzle-orm';
import { dbServer, runDbServerImmediateTransaction } from '../../db-server';
import { settings } from '../../schema';
import { createHostProviderLifecycleService } from './provider-lifecycle-service';
import { createFunctionModelPreferencesService, FUNCTION_MODEL_SETTING_KEYS, FUNCTION_PREFERENCES_KEY, FUNCTION_SWITCH_KEYS, FunctionModelError, type FunctionModelSources } from './function-model-preferences';
import { FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY } from './function-model-configuration-generation';

const ollama = createHostProviderLifecycleService().service;
export function readProductionFunctionModelSources(): FunctionModelSources {
    const rows = dbServer.select({ key: settings.key, value: settings.value }).from(settings)
        .where(inArray(settings.key, FUNCTION_MODEL_SETTING_KEYS)).all();
    return { settings: Object.fromEntries(rows.map(row => [row.key, row.value])), ollamaLifecycle: ollama.read() };
}
export const functionModelPreferencesService = createFunctionModelPreferencesService({
    readSources: readProductionFunctionModelSources, immediate: runDbServerImmediateTransaction,
    writeSettings(writes) {
        const allowed = [FUNCTION_PREFERENCES_KEY, FUNCTION_MODEL_CONFIGURATION_GENERATION_KEY, ...Object.values(FUNCTION_SWITCH_KEYS)];
        if (Object.keys(writes).some(key => !allowed.includes(key))) throw new FunctionModelError('input_invalid');
        for (const [key, value] of Object.entries(writes)) dbServer.insert(settings).values({ key: key, value: value })
            .onConflictDoUpdate({ target: settings.key, set: { value: value } }).run();
    },
});
