import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildFabricStatusSnapshot } from '../../lib/ai-providers/fabric/status.ts';
import type { FunctionModelPreferences } from '../../lib/ai-providers/fabric/function-model-preferences.ts';
import * as overview from '../../lib/intelligence-overview.ts';
import * as modelInstallView from '../../lib/local-voice/model-install-view.ts';
import { formatMandateExpiry } from '../../lib/mandate-expiry.ts';
import * as settingsNavigation from '../../lib/settings-navigation.ts';
import { element, flatten, mountContract, type TestNode } from './settings-presentation.test-support.ts';

const NOW = Date.UTC(2026, 11, 2, 9, 0, 0);
const revision = `sha256_${'a'.repeat(64)}`;
const option = `model_option_${'b'.repeat(32)}`;

function preferences(insightEnabled: boolean): FunctionModelPreferences {
    return {
        schemaVersion: 'mediflow.function-preferences.v2', revision, catalogRevision: revision, check: 'configuration_only',
        presets: ['host_defaults', 'all_off'], apply: 'denied',
        functions: (['patient_insight', 'smart_import', 'document_synthesis', 'treatment_reasoning'] as const).map(id => ({
            id, enabled: id === 'patient_insight' ? insightEnabled : true, defaultModelOptionId: option, defaultSource: 'host_configuration', bindingState: 'current',
            options: [{ modelOptionId: option, label: 'modello-sintetico:8b', provider: 'ollama', state: 'available_unqualified' }],
        })),
    };
}

type View = Readonly<{ dto: FunctionModelPreferences | null; proposed: FunctionModelPreferences | null; busy: boolean; error: string | null; saved: boolean }>;

function mountPage(view: View, voiceState: unknown = null) {
    const calls: string[] = [];
    const arrivals: Array<{ id: string; ready?: boolean }> = [];
    const client = {
        subscribe: () => () => {}, getSnapshot: () => view,
        cancel: () => calls.push('cancel'), preview: () => { calls.push('preview'); return Promise.resolve(); },
        apply: () => { calls.push('apply'); return Promise.resolve(); }, read: () => Promise.resolve(), reset: () => {},
    };
    const stub = (name: string) => (props: Record<string, unknown>) => element('div', { ...props, 'data-stub': name });
    const harness = mountContract('app/settings/intelligenza/page.tsx', 'default', {
        imports: {
            '@/components/local-voice-model-install': { LocalVoiceModelInstallView: stub('voice-model') },
            '@/components/security-provider': { useSecurity: () => ({ isAuthenticated: true, isLocked: false, authRecoveryState: 'ready' }) },
            '@/components/settings/fabric-capability-registry': { FabricCapabilityRegistry: stub('registry') },
            '@/components/settings/fabric-egress-section': { FabricEgressSection: stub('egress') },
            '@/components/settings/fabric-load-state': { FabricErrorState: stub('error'), FabricLoadingState: stub('loading') },
            '@/components/settings/fabric-provider-section': { FabricProviderSection: stub('provider') },
            '@/components/settings/fabric-venue-section': { FabricVenueSection: stub('venue') },
            '@/components/settings/function-status-panel': { FunctionStatusPanel: stub('function-status') },
            '@/components/settings/settings-section-link': { SettingsSectionLink: (props: Record<string, unknown>) => element('a', props) },
            '@/components/settings/settings-ui': { SETTINGS_PRIMARY_BUTTON_CLASS: 'primary', SETTINGS_SECONDARY_BUTTON_CLASS: 'secondary', SettingsSectionIntro: stub('intro') },
            '@/lib/function-models/browser': { createPreferencesClient: () => client },
            '@/lib/hooks/effects/use-intelligence-readings': {
                usePreferencesRead: () => {},
                useIntelligenceReadings: () => ({ loading: false, fabricPending: false, readAt: NOW,
                    fabric: { kind: 'read', value: { status: buildFabricStatusSnapshot(), observability: { observations: [] } } },
                    mandates: { kind: 'read', value: [] }, network: { kind: 'read', value: 'local-only' }, chatgpt: { kind: 'read', value: [] } }),
            },
            '@/lib/hooks/effects/use-local-voice-model-install': { useLocalVoiceModelInstall: () => ({ state: voiceState, busy: false, command: () => Promise.resolve() }) },
            '@/lib/hooks/use-hash-target': { useHashTarget: () => false },
            '@/lib/hooks/effects/use-hash-arrival': {
                useHashArrival: (id: string, options: { ready?: boolean }) => { arrivals.push({ id, ready: options.ready }); },
            },
            '@/lib/intelligence-overview': overview,
            '@/lib/live-query': { notifyDbChange: () => {} },
            '@/lib/local-voice/model-install-view': modelInstallView,
            '@/lib/mandate-expiry': { formatMandateExpiry },
            '@/lib/settings-navigation': settingsNavigation,
        },
    });
    const switches = () => flatten(harness.render()).filter(node => node.props.role === 'switch');
    const insight = () => switches().find(node => node.props['aria-label'] === 'Quadro paziente') as TestNode;
    const render = () => { arrivals.length = 0; return harness.render(); };
    return { switches, insight, calls, arrivals, render };
}

const read: View = { dto: preferences(true), proposed: null, busy: false, error: null, saved: false };

test('lo switch in attesa resta attivo durante l’anteprima e annulla la proposta senza scrivere', () => {
    const page = mountPage({ ...read, proposed: preferences(false) });
    assert.equal(page.insight().props['aria-checked'], false);
    assert.equal(page.insight().props.disabled, false);
    assert.ok(page.switches().filter(node => node.props['aria-label'] !== 'Quadro paziente').every(node => node.props.disabled === true));
    (page.insight().props.onClick as () => void)();
    assert.deepEqual(page.calls, ['cancel']);
});

test('durante l’applicazione lo switch in attesa è disattivato: una scrittura già partita non si presenta come annullata', () => {
    const page = mountPage({ ...read, proposed: preferences(false), busy: true });
    assert.equal(page.insight().props['aria-checked'], false);
    assert.equal(page.insight().props.disabled, true);
    assert.ok(page.switches().every(node => node.props.disabled === true));
});

test('senza proposta gli switch letti si possono usare e chiedono un’anteprima', () => {
    const page = mountPage(read);
    assert.equal(page.switches().length, 3);
    assert.ok(page.switches().every(node => node.props.disabled === false));
    (page.insight().props.onClick as () => void)();
    assert.deepEqual(page.calls, ['preview']);
});

test('l’ancora della dettatura aspetta lo stato del modello e scorre quando la sezione compare', () => {
    const loading = mountPage(read);
    const loadingTree = loading.render();
    assert.deepEqual(loading.arrivals, [{ id: settingsNavigation.DICTATION_ANCHOR, ready: false }]);
    assert.equal(flatten(loadingTree).some(node => node.props.id === settingsNavigation.DICTATION_ANCHOR), false);

    const ready = mountPage(read, { phase: 'running', received: 0, total: 0, reason: null });
    const readyTree = ready.render();
    assert.deepEqual(ready.arrivals, [{ id: settingsNavigation.DICTATION_ANCHOR, ready: true }]);
    assert.equal(flatten(readyTree).some(node => node.props.id === settingsNavigation.DICTATION_ANCHOR), true);
});

test('la ricerca della voce raggiunge anche la postazione senza installatore', () => {
    const unavailable = mountPage(read, { phase: 'unavailable', received: 0, total: 0, reason: 'launcher' });
    const tree = flatten(unavailable.render());
    assert.ok(tree.some(node => node.props.id === settingsNavigation.DICTATION_ANCHOR));
    assert.deepEqual(unavailable.arrivals, [{ id: settingsNavigation.DICTATION_ANCHOR, ready: true }]);
    assert.ok(tree.some(node => node.props.href === '/patients/new#registrazione'));
});
