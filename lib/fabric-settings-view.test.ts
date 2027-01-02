import { flatten, mountContract } from '../components/settings/settings-presentation.test-support.ts';
import * as fabricSettingsView from './fabric-settings-view';
import { providerDisclosureFor } from './ai-providers/fabric/provider-disclosure';
import assert from 'node:assert/strict';
import { test } from 'node:test';

import { FABRIC_CAPABILITY_DESCRIPTORS } from './ai-providers/fabric/catalog';
import { buildFabricStatusSnapshot } from './ai-providers/fabric/status';
import {
    DETERMINISTIC_CAPABILITY_IDS,
    FABRIC_VENUES,
    GENERATIVE_CAPABILITY_IDS,
} from './ai-providers/fabric/contract';
import {
    FABRIC_AVAILABILITY_COPY,
    PROVIDER_DISCLOSURE_LIFECYCLE_LABELS,
    describeProviderDisclosure,
    describeFabricCapabilityAvailability,
    groupFabricCapabilities,
    parseFabricSnapshotPair,
    venueReasonLabel,
} from './fabric-settings-view';

test('maps every availability disposition to truthful Italian copy', () => {
    assert.deepEqual(FABRIC_AVAILABILITY_COPY.available, {
        title: 'Disponibile nell’app',
        description: 'Puoi usare la funzione. Il servizio e il modello dipendono dalla configurazione.',
    });
    assert.equal(FABRIC_AVAILABILITY_COPY.proposal_only.title, 'Solo proposta');
    assert.equal(FABRIC_AVAILABILITY_COPY.unavailable.title, 'Non disponibile');
});

test('describes executable and terminally unavailable capabilities without implied runtime claims', () => {
    const snapshot = buildFabricStatusSnapshot();
    const byId = Object.fromEntries(snapshot.capabilities.map((capability) => [capability.id, capability]));

    assert.deepEqual(describeFabricCapabilityAvailability(byId.ocr!), {
        status: FABRIC_AVAILABILITY_COPY.unavailable,
        venues: 'Nessuna sede: funzione non eseguibile',
        egress: 'Non applicabile',
        disposition: 'unavailable',
        terminalUnavailable: true,
    });
    assert.deepEqual(describeFabricCapabilityAvailability(byId.smart_import!), {
        status: FABRIC_AVAILABILITY_COPY.proposal_only,
        venues: 'Questo Mac · Postazione principale',
        egress: 'Solo locale',
        disposition: 'proposal_only',
        terminalUnavailable: false,
    });
    assert.equal(
        describeFabricCapabilityAvailability(byId.icd_lookup!).status.title,
        'Disponibile nell’app',
    );
});

test('descrive provider dichiarati ed effettivi senza trasformare lifecycle o readiness in runtime', () => {
    const snapshot = buildFabricStatusSnapshot({
        ollama: () => ({
            status: 'available',
            record: { lifecycle: {
                schemaVersion: 'mediflow.ai.provider-lifecycle.v1',
                provider: 'ollama',
                credentialClass: 'local_model',
                status: 'available_unqualified',
            } },
        }),
    });
    const [local, ...cloud] = snapshot.providerDisclosure.providers;
    const ollama = describeProviderDisclosure(local);
    assert.equal(ollama.lifecycle, PROVIDER_DISCLOSURE_LIFECYCLE_LABELS.available_unqualified);
    assert.match(ollama.declared, /Solo proposte su questo Mac/u);
    assert.equal(ollama.executionDisposition, 'Esecuzione da verificare');
    assert.equal(local.effective.runtimeObservation, 'not_observed');
    assert.equal(local.effective.venue, null);
    assert.equal(local.effective.egress, null);
    for (const row of cloud) {
        const presentation = describeProviderDisclosure(row);
        assert.equal(presentation.lifecycle, 'Non applicabile');
        assert.equal(presentation.executionDisposition, 'Esecuzione disabilitata nel registro');
        assert.match(presentation.declared, /L’abbonamento a (ChatGPT|Claude) non include l’accesso alle API/u);
    }
    for (const state of ['revoked', 'degraded', 'missing', 'corrupt', 'unavailable', 'invalid'] as const) {
        const unavailable = describeProviderDisclosure(providerDisclosureFor(state).providers[0]);
        assert.equal(unavailable.executionDisposition, 'Esecuzione bloccata');
        assert.equal(unavailable.lifecycle, PROVIDER_DISCLOSURE_LIFECYCLE_LABELS[state]);
    }
});

test('groups and orders the complete registry by capability class', () => {
    const capabilities = Object.values(FABRIC_CAPABILITY_DESCRIPTORS).map((descriptor) => ({
        id: descriptor.id,
        class: descriptor.class,
        operation: descriptor.operation,
        review: descriptor.review,
        availabilityDisposition: descriptor.availabilityDisposition,
        venues: descriptor.venues,
        egressProfile: {
            id: descriptor.egressProfileId,
            version: 'mediflow.ai.egress-profile.v1' as const,
            egress: descriptor.egressProfileId === 'local_only'
                ? 'none' as const
                : 'redacted_explicit_consent' as const,
        },
        killSwitch: descriptor.killSwitch,
        contractSchema: descriptor.contractSchema,
    }));

    const groups = groupFabricCapabilities(capabilities);
    assert.equal(groups.length, 2);
    assert.equal(groups[0].id, 'generative');
    assert.deepEqual(groups[0].capabilities.map((item) => item.id), [...GENERATIVE_CAPABILITY_IDS]);
    assert.equal(groups[1].id, 'deterministic');
    assert.deepEqual(groups[1].capabilities.map((item) => item.id), [...DETERMINISTIC_CAPABILITY_IDS]);
});

test('rejects every non-canonical capability field and unexpected status key', () => {
    const observability = {
        schemaVersion: 'mediflow.ai.fabric-observability.v1',
        fallback: 'denied_by_contract',
        observations: FABRIC_VENUES.map((venue) => ({ venue, state: 'unknown', reason: 'not_probed' })),
    };
    const valid = () => structuredClone(buildFabricStatusSnapshot()) as unknown as Record<string, unknown> & {
        capabilities: Array<Record<string, unknown>>;
        providerDisclosure: { providers: Array<Record<string, unknown>> };
    };
    assert.equal(parseFabricSnapshotPair(valid(), observability).status.capabilities.length, 18);

    const mutations: Array<readonly [string, (status: ReturnType<typeof valid>) => void]> = [
        ['missing availability disposition', (status) => { delete status.capabilities[0].availabilityDisposition; }],
        ['unknown availability disposition', (status) => { status.capabilities[0].availabilityDisposition = 'ready'; }],
        ['generative disposition drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'patient_insight')!;
            capability.availabilityDisposition = 'available';
        }],
        ['deterministic disposition drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'icd_lookup')!;
            capability.availabilityDisposition = 'proposal_only';
        }],
        ['OCR disposition drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.availabilityDisposition = 'available';
        }],
        ['OCR venue drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.venues = ['local_process'];
        }],
        ['OCR kill switch drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.killSwitch = 'aiOcrKillSwitch';
        }],
        ['class drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.class = 'deterministic';
        }],
        ['operation drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.operation = 'lookup';
        }],
        ['review drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.review = 'informational';
        }],
        ['executable venue order drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.venues = ['home_base', 'local_process'];
        }],
        ['egress profile drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.egressProfile = {
                id: 'cloud_authorized_redacted',
                version: 'mediflow.ai.egress-profile.v1',
                egress: 'redacted_explicit_consent',
            };
        }],
        ['kill switch drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.killSwitch = null;
        }],
        ['contract schema drift', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'smart_import')!;
            capability.contractSchema = null;
        }],
        ['provider key leak', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.provider = 'ollama';
        }],
        ['fallback key leak', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.fallback = 'none';
        }],
        ['entry point key leak', (status) => {
            const capability = status.capabilities.find((item) => item.id === 'ocr')!;
            capability.entryPoint = 'app/api/ocr/extract/route.ts';
        }],
    ];
    for (const [label, mutate] of mutations) {
        const status = valid();
        mutate(status);
        assert.throws(
            () => parseFabricSnapshotPair(status, observability),
            /Registro delle funzioni Fabric non conforme/u,
            label,
        );
    }

    for (const [label, mutate] of [
        ['contract version drift', (status: ReturnType<typeof valid>) => { status.contractVersion = 'other'; }],
        ['readiness note drift', (status: ReturnType<typeof valid>) => { status.readinessNote = 'ready'; }],
        ['unexpected root key', (status: ReturnType<typeof valid>) => { status.provider = 'ollama'; }],
    ] as const) {
        const status = valid();
        mutate(status);
        assert.throws(
            () => parseFabricSnapshotPair(status, observability),
            /Snapshot Fabric non conforme/u,
            label,
        );
    }

    for (const [label, mutate] of [
        ['provider order drift', (status: ReturnType<typeof valid>) => {
            status.providerDisclosure.providers.reverse();
        }],
        ['provider runtime overclaim', (status: ReturnType<typeof valid>) => {
            (status.providerDisclosure.providers[0].effective as Record<string, unknown>).runtimeObservation = 'observed';
        }],
        ['provider venue leak', (status: ReturnType<typeof valid>) => {
            (status.providerDisclosure.providers[0].effective as Record<string, unknown>).venue = 'local_process';
        }],
        ['cloud execution drift', (status: ReturnType<typeof valid>) => {
            (status.providerDisclosure.providers[2].effective as Record<string, unknown>).executionDisposition = 'not_observed';
        }],
        ['provider secret field', (status: ReturnType<typeof valid>) => {
            status.providerDisclosure.providers[0].endpoint = 'synthetic-local-endpoint';
        }],
    ] as const) {
        const status = valid();
        mutate(status);
        assert.throws(
            () => parseFabricSnapshotPair(status, observability),
            /Disclosure provider Fabric non conforme/u,
            label,
        );
    }
});

test('stato di esecuzione non ammesso, motivo assente e dati estranei non si presentano come una lettura riuscita', () => {
    const observations = FABRIC_VENUES.map(venue => ({ venue, state: 'unknown', reason: 'not_probed' }));
    const observability = { schemaVersion: 'mediflow.ai.fabric-observability.v1', fallback: 'denied_by_contract', observations };
    for (const mutation of [{ state: 'ready' }, { state: 'offline', reason: null }, { state: 'unknown', reason: null }, { extra: 'sintetico' }]) {
        assert.throws(() => parseFabricSnapshotPair(buildFabricStatusSnapshot(), {
            ...observability, observations: [{ ...observations[0], ...mutation }, ...observations.slice(1)],
        }), /Osservazioni Fabric/u);
    }
    assert.throws(() => parseFabricSnapshotPair(buildFabricStatusSnapshot(), { ...observability, extra: true }));
});

test('le funzioni senza chiamanti non sono presentate come utilizzabili', () => {
    const byId = Object.fromEntries(buildFabricStatusSnapshot().capabilities.map(capability => [capability.id, capability]));
    for (const id of ['dossier_step_entries', 'patient_summary_synthesis']) {
        const shown = describeFabricCapabilityAvailability(byId[id]!);
        assert.equal(shown.status.title, 'Non disponibile', id);
        assert.equal(shown.terminalUnavailable, true, id);
    }
    const capabilities = Object.values(byId);
    const rows = flatten(mountContract('components/settings/fabric-capability-registry.tsx', 'FabricCapabilityRegistry', {
        props: { snapshot: { capabilities } }, imports: { '@/lib/fabric-settings-view': fabricSettingsView },
    }).render());
    for (const { id, availabilityDisposition } of capabilities) {
        const row = rows.find(node => node.props['data-testid'] === `fabric-availability-${id}`);
        const callable = !['dossier_step_entries', 'patient_summary_synthesis'].includes(id);
        assert.equal(row?.props['data-disposition'], callable ? availabilityDisposition : 'unavailable', id);
    }
});

test('i limiti dei modelli locali attraversano il contratto e hanno un testo chiaro', () => {
    for (const [reason, label] of [
        ['no_local_models', 'Ollama risponde, ma non ha modelli locali installati.'],
        ['configured_model_missing', 'Ollama risponde, ma il modello scelto non è installato.'],
    ] as const) {
        const observations = FABRIC_VENUES.map(venue => venue === 'local_process'
            ? { venue, state: 'degraded', reason } : { venue, state: 'unknown', reason: 'not_probed' });
        const { observability } = parseFabricSnapshotPair(buildFabricStatusSnapshot(), {
            schemaVersion: 'mediflow.ai.fabric-observability.v1', fallback: 'denied_by_contract', observations,
        });
        assert.deepEqual(observability.observations[0], { venue: 'local_process', state: 'degraded', reason });
        assert.equal(venueReasonLabel(reason), label);
    }
});
