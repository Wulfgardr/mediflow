import { demoIdentifier } from './fixtures/demo-identifiers.mjs';
import assert from 'node:assert/strict';
import test from 'node:test';
import { SISS_PORTAL_URLS } from './siss-adapter';
import { SISS_ACTION_LIST } from './siss-catalog';
import { SISS_ACTION_URLS } from './siss-urls';
import {
    createSissPatientContextHandoff,
    SissPatientContextError,
} from './siss-patient-context';
import {
    isSissPatientContextHandoffResult,
    resolveSissPatientContextAction,
} from './siss-patient-context-shared';

test('resolveSissPatientContextAction accepts supported contextual actions only', () => {
    assert.equal(resolveSissPatientContextAction('fse.lookup'), 'fse.lookup');
    assert.equal(resolveSissPatientContextAction('registry.lookup'), 'registry.lookup');
    assert.equal(resolveSissPatientContextAction('menu.open'), 'menu.open');
    assert.equal(resolveSissPatientContextAction('prosthetics.open'), 'prosthetics.open');
    for (const action of ['sgdt.lookup', 'vaccination.lookup', 'sickness.open', 'injury.open', 'infectious.open', 'consent.open']) {
        assert.equal(resolveSissPatientContextAction(action), action);
    }
    assert.equal(resolveSissPatientContextAction('unknown.action'), null);
    assert.equal(resolveSissPatientContextAction(42), null);
});

test('createSissPatientContextHandoff takes title, message and URL of every CF action from the catalog', async () => {
    const cfActions = SISS_ACTION_LIST.filter((item) => item.requiresFiscalCode);
    assert.equal(cfActions.length, 10);
    for (const descriptor of cfActions) {
        const result = await createSissPatientContextHandoff({
            patientId: `patient-ctx-${descriptor.action}`,
            patientTaxCode: demoIdentifier(11).toLowerCase(),
            action: descriptor.action,
        });

        assert.equal(result.status, 'handoff');
        assert.equal(result.action, descriptor.action);
        assert.equal(result.title, descriptor.label);
        assert.equal(result.mode, 'portal-handoff');
        assert.equal(result.handoffUrl, SISS_ACTION_URLS[descriptor.action]);
        assert.equal(result.clipboardText, demoIdentifier(11));
        assert.equal(result.message, descriptor.handoffMessage);
        assert.doesNotMatch(result.message, /CF_TEST_00000011/i);
        assert.doesNotMatch(result.message, new RegExp(demoIdentifier(11), 'i'));
        assert.match(result.correlationId, /^siss-/);
        assert.equal(isSissPatientContextHandoffResult(result), true);
    }
});

test('isSissPatientContextHandoffResult rejects malformed payloads', async () => {
    const valid = await createSissPatientContextHandoff({ patientId: 'patient-ctx-guard', patientTaxCode: '', action: 'menu.open' });
    assert.equal(isSissPatientContextHandoffResult(valid), true);
    for (const value of [
        null,
        'handoff',
        { ...valid, status: 'error' },
        { ...valid, action: 'unknown.action' },
        { ...valid, mode: 'scraping' },
        { ...valid, handoffUrl: 42 },
        { ...valid, clipboardText: 7 },
        { ...valid, title: undefined },
        { status: 'handoff', action: 'menu.open' },
    ]) {
        assert.equal(isSissPatientContextHandoffResult(value), false, JSON.stringify(value));
    }
});

test('createSissPatientContextHandoff opens menu even without fiscal code', async () => {
    const result = await createSissPatientContextHandoff({
        patientId: 'patient-ctx-menu',
        patientTaxCode: '',
        action: 'menu.open',
    });

    assert.equal(result.action, 'menu.open');
    assert.equal(result.title, 'Menu SISS');
    assert.equal(result.handoffUrl, SISS_PORTAL_URLS['menu.open']);
    assert.equal(result.clipboardText, null);
});

test('createSissPatientContextHandoff opens menu even with an invalid fiscal code', async () => {
    const result = await createSissPatientContextHandoff({
        patientId: 'patient-ctx-menu-invalid',
        patientTaxCode: 'TEST-001',
        action: 'menu.open',
    });

    assert.equal(result.action, 'menu.open');
    assert.equal(result.handoffUrl, SISS_PORTAL_URLS['menu.open']);
    assert.equal(result.clipboardText, null);
});

test('createSissPatientContextHandoff rejects patients without tax code', async () => {
    await assert.rejects(
        createSissPatientContextHandoff({
            patientId: 'patient-ctx-3',
            patientTaxCode: '',
            action: 'fse.lookup',
        }),
        (error: unknown) => {
            if (!(error instanceof SissPatientContextError)) {
                return false;
            }
            assert.equal(error.code, 'SISS_PATIENT_NOT_READY');
            assert.equal(error.status, 400);
            return true;
        },
    );
});

test('createSissPatientContextHandoff maps adapter errors to API-safe failures', async () => {
    await assert.rejects(
        createSissPatientContextHandoff(
            {
                patientId: 'patient-ctx-4',
                patientTaxCode: demoIdentifier(11),
                action: 'prescription.create',
            },
            {
                transport: async () => ({
                    ok: false,
                    status: 401,
                }),
            },
        ),
        (error: unknown) => {
            if (!(error instanceof SissPatientContextError)) {
                return false;
            }
            assert.equal(error.code, 'SISS_HANDOFF_FAILED');
            assert.equal(error.status, 401);
            assert.match(error.correlationId ?? '', /^siss-/);
            return true;
        },
    );
});
