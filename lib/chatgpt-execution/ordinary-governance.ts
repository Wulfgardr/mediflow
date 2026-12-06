/* named host composition. No caller settings, readiness callback or grant. */
import 'server-only';
import type { RedactionRuntimeIdentity } from '../redaction-runtime-identity';
import { readRedactionReadiness } from '../ai-preparation/redaction-readiness';
import { isAiLaneEnabledValue } from '../ai-lane-kill-switch';
import { FUNCTION_SWITCH_KEYS, type FunctionModelId } from '../ai-providers/fabric/function-model-preferences';
import { readOrdinaryCloudSettings, type OrdinaryCloudSettings } from '../chatgpt-product/ordinary-settings';
import type { OrdinaryRunnerConfiguration, PreparedOrdinaryRead } from './ordinary-preparation';

export type OrdinaryGovernanceSnapshot = Readonly<{ settings: OrdinaryCloudSettings; configuration: OrdinaryRunnerConfiguration;
    identity: RedactionRuntimeIdentity; evidenceDigest: string; expiresAt: number }>;
/** Positive preflight is technical evidence, never authority to send a payload. */
export async function readOrdinaryGovernance(functionId: FunctionModelId, prepared?: PreparedOrdinaryRead): Promise<OrdinaryGovernanceSnapshot> {
    if (!Object.hasOwn(FUNCTION_SWITCH_KEYS, functionId)) throw new Error('ordinary_function_invalid');
    const settings = await readOrdinaryCloudSettings();
    if (!settings.enabled || settings.retention !== 'chatgpt_service_terms_apply' || !isAiLaneEnabledValue(settings.lanes[functionId])) throw new Error('ordinary_egress_disabled');
    const readiness = readRedactionReadiness(prepared ? prepared.redactionIdentity : undefined);
    const current = await readOrdinaryCloudSettings();
    if (settings.revision !== current.revision || !current.enabled || current.lanes[functionId] !== settings.lanes[functionId]) throw new Error('ordinary_settings_changed');
    readiness.assertUnchanged();
    return Object.freeze({ settings: current, configuration: readiness.configuration, identity: readiness.identity,
        evidenceDigest: readiness.evidenceDigest, expiresAt: readiness.expiresAt });
}
