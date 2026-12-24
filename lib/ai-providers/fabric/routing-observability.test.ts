import assert from 'node:assert/strict';
import test from 'node:test';
import { FabricPolicyError } from './contract.ts';
import {
    buildObservabilitySnapshot,
    observeHomeBaseConfiguration,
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
