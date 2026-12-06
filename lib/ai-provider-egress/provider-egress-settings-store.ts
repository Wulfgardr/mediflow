import 'server-only';
import {
    applyProviderEgressSettingsChange, parseProviderEgressSettings, PROVIDER_EGRESS_SETTINGS_KEY, ProviderEgressSettingsError,
    serializeProviderEgressSettings, type ProviderEgressSettings, type ProviderEgressSettingsChange,
} from './provider-egress-settings';

async function database() {
    const [{ dbServer, runDbServerImmediateTransaction }, { settings }, { eq }] = await Promise.all([
        import('../db-server'), import('../schema'), import('drizzle-orm')]);
    return { dbServer, runDbServerImmediateTransaction, settings, eq };
}

export async function readProviderEgressSettings(): Promise<ProviderEgressSettings> {
    const { dbServer, settings, eq } = await database();
    const row = dbServer.select({ value: settings.value }).from(settings).where(eq(settings.key, PROVIDER_EGRESS_SETTINGS_KEY)).get();
    return parseProviderEgressSettings(row?.value);
}

/** Only the authenticated provider egress route writes this key, with revision CAS. */
export async function writeProviderEgressSettings(expectedRevision: string, change: ProviderEgressSettingsChange): Promise<ProviderEgressSettings> {
    const { dbServer, runDbServerImmediateTransaction, settings, eq } = await database();
    return runDbServerImmediateTransaction(() => {
        const row = dbServer.select({ value: settings.value }).from(settings).where(eq(settings.key, PROVIDER_EGRESS_SETTINGS_KEY)).get();
        const before = parseProviderEgressSettings(row?.value);
        if (before.revision !== expectedRevision) throw new ProviderEgressSettingsError('revision_conflict');
        const after = applyProviderEgressSettingsChange(before, change);
        const value = serializeProviderEgressSettings(after);
        dbServer.insert(settings).values({ key: PROVIDER_EGRESS_SETTINGS_KEY, value })
            .onConflictDoUpdate({ target: settings.key, set: { value } }).run();
        return after;
    });
}
