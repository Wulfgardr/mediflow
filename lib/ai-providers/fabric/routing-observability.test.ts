import assert from 'node:assert/strict';
import test from 'node:test';
import { FabricPolicyError } from './contract.ts';
import {
    buildObservabilitySnapshot,
    observeHomeBaseConfiguration,
    enabledFunctionModels,
    observeLocalOllamaTags,
    observeRequestedVenue,
    observeVenue,
    type VenueObservation,
} from './routing-observability.ts';

test('Home-base mode never substitutes a successful connection probe', () => {
    assert.deepEqual(observeHomeBaseConfiguration(true), { venue: 'home_base', state: 'unknown', reason: 'not_probed' });
    assert.deepEqual(observeHomeBaseConfiguration(false), { venue: 'home_base', state: 'offline', reason: 'mode_disabled' });
});

test('una sede non disponibile porta il suo codice di negazione', () => {
    for (const [state, reason, code] of [
        ['offline', 'daemon_unreachable', 'venue_offline'],
        ['degraded', 'daemon_unreachable', 'venue_degraded'],
        ['unknown', 'not_probed', 'venue_unknown'],
        ['available', null, null],
    ] as const) assert.equal(observeRequestedVenue('local_process', [observeVenue('local_process', state, reason)]).denialCode, code);
});

test('osservazione mancante diventa unknown/not_probed e nega la risoluzione', () => {
    const observed = observeRequestedVenue('local_process', [observeVenue('home_base', 'offline', 'mode_disabled')]);
    assert.equal(observed.denialCode, 'venue_unknown');
    assert.deepEqual(observed.observations.find(({ venue }) => venue === 'local_process'),
        { venue: 'local_process', state: 'unknown', reason: 'not_probed' });
    assert.equal(Object.isFrozen(observed.observations), true);
    assert.equal(JSON.stringify(observed).includes('http'), false);
});

test('observeVenue valida reason, congela gli oggetti e usa un solo snapshot', () => {
    assert.throws(
        () => observeVenue('local_process', 'offline', null),
        (error) => error instanceof FabricPolicyError && error.code === 'policy_invalid',
    );
    assert.throws(
        () => observeVenue('local_process', 'unknown', null),
        (error) => error instanceof FabricPolicyError && error.code === 'policy_invalid',
    );
    assert.equal(Object.isFrozen(observeVenue('local_process', 'available', null)), true);

    let iterations = 0;
    const observations = [observeVenue('local_process', 'offline', 'daemon_unreachable')];
    Object.defineProperty(observations, Symbol.iterator, {
        value: function* () {
            iterations += 1;
            yield iterations === 1
                ? observeVenue('local_process', 'offline', 'daemon_unreachable')
                : observeVenue('local_process', 'available', null);
        },
    });

    const result = observeRequestedVenue('local_process', observations);
    assert.equal(iterations, 1);
    assert.equal(result.denialCode, 'venue_offline');
});

test('rifiuta osservazioni duplicate senza scegliere per ordine', () => {
    assert.throws(
        () => buildObservabilitySnapshot([
            observeVenue('local_process', 'available', null),
            observeVenue('local_process', 'offline', 'daemon_unreachable'),
        ]),
        (error) => error instanceof FabricPolicyError && error.code === 'policy_invalid',
    );
    assert.throws(
        () => observeRequestedVenue('local_process', [
            observeVenue('local_process', 'offline', 'daemon_unreachable'),
            observeVenue('local_process', 'available', null),
        ]),
        (error) => error instanceof FabricPolicyError && error.code === 'policy_invalid',
    );
});

test('snapshot osservabilita valida, ordina e congela le venue', () => {
    const snapshot = buildObservabilitySnapshot([
        observeVenue('cloud', 'offline', 'egress_profile_closed'),
        observeVenue('local_process', 'available', null),
        observeVenue('on_device', 'unknown', 'not_implemented'),
        observeVenue('home_base', 'offline', 'mode_disabled'),
    ]);

    assert.deepEqual(
        snapshot.observations.map(({ venue }) => venue),
        ['local_process', 'home_base', 'on_device', 'cloud'],
    );
    assert.equal(Object.isFrozen(snapshot), true);
    assert.equal(Object.isFrozen(snapshot.observations), true);
    for (const observation of snapshot.observations) {
        assert.equal(Object.isFrozen(observation), true);
    }
    assert.throws(
        () => buildObservabilitySnapshot('not-an-array' as unknown as VenueObservation[]),
        (error) => error instanceof FabricPolicyError && error.code === 'policy_invalid',
    );
});

const localTag = (name: string) => ({ name, model: name, size: 42, digest: 'd'.repeat(64) });

test('un elenco illeggibile non equivale a un servizio senza modelli', () => {
    for (const payload of [null, undefined, [], 'synthetic', {}, { models: null }, { models: {} }]) {
        assert.deepEqual(observeLocalOllamaTags(payload, []), { venue: 'local_process', state: 'offline', reason: 'daemon_unreachable' });
    }
});

test('un servizio che risponde senza modelli locali non è disponibile', () => {
    const remote = { ...localTag('synthetic-remote:cloud'), remote_host: 'synthetic.invalid', remote_model: 'synthetic-remote' };
    for (const models of [[], [remote], [null, 'synthetic', { name: 'senza-digest', size: 42 }, { ...localTag('vuoto'), size: 0 }]]) {
        for (const configured of [[], ['synthetic-local']]) {
            assert.deepEqual(observeLocalOllamaTags({ models }, configured), { venue: 'local_process', state: 'degraded', reason: 'no_local_models' });
        }
    }
    assert.equal(observeLocalOllamaTags({ models: [localTag('synthetic-local'), remote] }, ['synthetic-remote:cloud']).reason, 'configured_model_missing');
});

test('preferenze illeggibili lasciano lo stato non verificato, senza accusare un modello', () => {
    assert.deepEqual(observeLocalOllamaTags({ models: [localTag('synthetic-local')] }, null), { venue: 'local_process', state: 'unknown', reason: 'not_probed' });
});

test('contano solo i modelli scelti nelle funzioni accese', () => {
    const row = { id: 'patient_insight', enabled: true, defaultModelOptionId: 'scelto', defaultSource: 'saved_preference', bindingState: 'current',
        options: [{ modelOptionId: 'altro', label: 'synthetic-other', provider: 'ollama', state: 'unavailable' }, { modelOptionId: 'scelto', label: 'synthetic-local', provider: 'ollama', state: 'available_unqualified' }] } as const;
    assert.deepEqual(enabledFunctionModels([row, { ...row, id: 'smart_import', enabled: false }, { ...row, id: 'treatment_reasoning' }]), ['synthetic-local']);
    assert.deepEqual(enabledFunctionModels([{ ...row, defaultModelOptionId: 'assente' }]), ['']);
});

test('la disponibilità richiede installato ogni modello delle funzioni accese', () => {
    const payload = { models: [localTag('synthetic-local:latest'), { ...localTag('synthetic-other:8b'), model: undefined }] };
    for (const configured of [[], ['synthetic-local'], ['synthetic-local:latest'], ['synthetic-local', 'synthetic-other:8b']]) {
        assert.deepEqual(observeLocalOllamaTags(payload, configured), { venue: 'local_process', state: 'available', reason: null });
    }
    for (const configured of [[''], ['   '], ['synthetic-absent'], ['synthetic-other'], ['synthetic-local', 'synthetic-local:8b']]) {
        assert.deepEqual(observeLocalOllamaTags(payload, configured), { venue: 'local_process', state: 'degraded', reason: 'configured_model_missing' });
    }
});
