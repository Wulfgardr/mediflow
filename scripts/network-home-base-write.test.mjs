#!/usr/bin/env node
import { syntheticTaxCode } from '../lib/patient-identity.test-support.ts';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { storedReadProofs } from '../lib/test-fixtures/read-proofs.ts';
import { loginWithWebAuthControl } from './web-auth-control-test-client.mjs';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3400';
const LOCAL_API_TOKEN = process.env.MEDIFLOW_LOCAL_API_TOKEN || 'mediflow-network-write-smoke-local-token';
const USERNAME = process.env.E2E_USERNAME || 'admin';
const PIN = process.env.E2E_PIN || '1234';
const REPORT_PATH = resolveReportPath();
const READ_CAPABILITY = 'network.replica.readonly-patients';
const WRITE_CAPABILITY = 'network.replica.write-patient-profile';

function syntheticSealedPhone(label) {
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', crypto.randomBytes(32), iv);
    const encrypted = Buffer.concat([cipher.update(JSON.stringify(label)), cipher.final(), cipher.getAuthTag()]);
    return `ENC:${iv.toString('base64')}:${encrypted.toString('base64')}`;
}
const PHONE_ONE = syntheticSealedPhone('synthetic-phone-one');
const PHONE_TWO = syntheticSealedPhone('synthetic-phone-two');
const PHONE_NINE = syntheticSealedPhone('synthetic-phone-nine');

const scenarioResults = [];

after(() => {
    const report = {
        generatedAt: new Date().toISOString(),
        baseUrl: BASE_URL,
        scenarios: scenarioResults,
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[network-home-base-write] Report written to ${REPORT_PATH}`);
});

test('paired patient profile write requires write capability, session, scope, and version', async () => {
    await assertServerReady();

    const ambulatoryId = await resolveDefaultAmbulatoryId();
    await enableHomeBaseMode();
    const patientId = await createSeedPatient(ambulatoryId);

    try {
        const readOnlyClient = await pairClient(['network.replica.readonly-patients'], 'Desk iPad readonly');
        const writeClient = await pairClient([READ_CAPABILITY, WRITE_CAPABILITY], 'Desk iPad writer');

        const login = await loginWithWebAuthControl(BASE_URL, { username: USERNAME, password: PIN });
        assert.equal(login.response.status, 200);
        const sessionHeaders = login.webHeaders;

        const readOnlyWrite = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(readOnlyClient),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                phone: PHONE_ONE,
            },
        });
        assert.equal(readOnlyWrite.response.status, 403);

        const missingSession = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: pairedHeaders(writeClient),
            body: {
                version: 1,
                phone: PHONE_ONE,
            },
        });
        assert.equal(missingSession.response.status, 401);

        const update = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                phone: PHONE_ONE,
                isArchived: true,
            },
        });
        assert.equal(update.response.status, 200);
        assert.deepEqual(update.json, { success: true });

        const detail = await request('GET', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
        });
        assert.equal(detail.response.status, 200);
        assert.equal(detail.json?.phone, PHONE_ONE);
        assert.equal(detail.json?.isArchived, true);
        assert.equal(detail.json?.version, 2);

        const conflict = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                phone: PHONE_TWO,
            },
        });
        assert.equal(conflict.response.status, 409);
        assert.equal(conflict.json?.code, 'VERSION_CONFLICT');
        assert.equal(conflict.json?.currentVersion, 2);

        const aiField = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
            body: {
                version: 2,
                aiSummary: 'blocked remote AI field',
            },
        });
        assert.equal(aiField.response.status, 403);
        assert.equal(aiField.json?.error, 'Network patient write boundary excludes AI fields');

        const audit = await request('GET', `/api/system/audit?eventType=patient.updated&subjectType=patient&limit=20`, {
            headers: {
                ...sessionHeaders,
            },
        });
        assert.equal(audit.response.status, 200);
        assert.ok(Array.isArray(audit.json));
        const event = audit.json.find((row) => row.subjectRef === patientId);
        assert.ok(event, 'Expected a patient.updated audit event for the network write');
        assert.equal(event.actorType, 'user');
        assert.equal(event.sourceSurface, 'native');
        assert.deepEqual(event.redactedMetadata?.changedFields, ['phone', 'isArchived']);
        assert.ok(event.redactedMetadata?.flags?.includes('auth:paired-client'));
        assert.ok(event.redactedMetadata?.flags?.includes(`paired-client:${writeClient.pairedClientId}`));

        scenarioResults.push({
            name: 'paired patient profile write',
            ambulatoryId,
            patientId,
            readOnlyForbiddenStatus: readOnlyWrite.response.status,
            missingSessionStatus: missingSession.response.status,
            updateStatus: update.response.status,
            conflictStatus: conflict.response.status,
            aiFieldStatus: aiField.response.status,
            pairedClientId: writeClient.pairedClientId,
        });
    } finally {
        await cleanupPatient(patientId);
    }
});

test('disabling home-base mode makes paired-client tokens inert until re-enabled', async () => {
    await assertServerReady();

    const ambulatoryId = await resolveDefaultAmbulatoryId();
    await enableHomeBaseMode();
    const patientId = await createSeedPatient(ambulatoryId);

    try {
        const writeClient = await pairClient([READ_CAPABILITY, WRITE_CAPABILITY], 'Desk iPad mode gate');

        const login = await loginWithWebAuthControl(BASE_URL, { username: USERNAME, password: PIN });
        assert.equal(login.response.status, 200);
        const sessionHeaders = login.webHeaders;

        await setNetworkMode('local-only');

        const gatedWrite = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                phone: PHONE_NINE,
            },
        });
        assert.equal(gatedWrite.response.status, 403);
        assert.equal(gatedWrite.json?.code, 'NETWORK_MODE_DISABLED');

        const gatedRead = await request('GET', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
        });
        assert.equal(gatedRead.response.status, 403);
        assert.equal(gatedRead.json?.code, 'NETWORK_MODE_DISABLED');

        await setNetworkMode('network-home-base');

        const update = await request('PUT', `/api/v1/network/patients/${patientId}`, {
            headers: {
                ...pairedHeaders(writeClient),
                ...sessionHeaders,
            },
            body: {
                version: 1,
                phone: PHONE_NINE,
            },
        });
        assert.equal(update.response.status, 200);
        assert.deepEqual(update.json, { success: true });

        scenarioResults.push({
            name: 'paired-client mode gate',
            ambulatoryId,
            patientId,
            gatedWriteStatus: gatedWrite.response.status,
            gatedWriteCode: gatedWrite.json?.code,
            gatedReadStatus: gatedRead.response.status,
            reEnabledUpdateStatus: update.response.status,
            pairedClientId: writeClient.pairedClientId,
        });
    } finally {
        await setNetworkMode('network-home-base');
        await cleanupPatient(patientId);
    }
});

test('canonical profile update keeps Web, token-only and paired wire with caller-key replay protected by CAS', async () => {
    await assertServerReady();
    const ambulatoryId = await resolveDefaultAmbulatoryId();
    await enableHomeBaseMode();
    const login = await loginWithWebAuthControl(BASE_URL, { username: USERNAME, password: PIN });
    assert.equal(login.response.status, 200);
    const client = await pairClient([READ_CAPABILITY, WRITE_CAPABILITY], 'Synthetic canonical dispatcher');
    for (const surface of ['web', 'local-v1', 'paired']) {
        const patientId = await createSeedPatient(ambulatoryId);
        const pathname = `${surface === 'web' ? '/api' : surface === 'local-v1' ? '/api/v1' : '/api/v1/network'}/patients/${patientId}`;
        const headers = surface === 'local-v1' ? localApiHeaders() : surface === 'web' ? login.webHeaders
            : { ...login.webHeaders, ...pairedHeaders(client) };
        try {
            const before = await request('GET', `/api/v1/patients/${patientId}`, { headers: localApiHeaders() });
            assert.equal(before.response.status, 200);
            const body = { version: 1, notes: PHONE_ONE, idempotencyKey: 'synthetic-caller-key',
                executionId: 'caller-execution', operationId: 'untrusted.operation', contractVersion: 99,
                executor: 'rust', purpose: 'claimed-purpose', confirmation: 'human-confirmed', authorization: { allowed: true },
                author: { ref: 'forged-actor' }, scopeAmbulatoryId: 'wrong-scope', patientId: 'wrong-patient' };
            const first = await request('PUT', pathname, { headers: { ...headers, 'Idempotency-Key': body.idempotencyKey }, body });
            assert.equal(first.response.status, 200, surface); assert.deepEqual(first.json, { success: true });
            const retry = await request('PUT', pathname, { headers: { ...headers, 'Idempotency-Key': body.idempotencyKey }, body });
            assert.equal(retry.response.status, 409, surface); assert.equal(retry.json?.code, 'VERSION_CONFLICT');
            const detail = await request('GET', `/api/v1/patients/${patientId}`, { headers: localApiHeaders() });
            assert.equal(detail.json.version, 2); assert.equal(detail.json.notes, PHONE_ONE);
            for (const field of Object.keys(before.json)) {
                if (!['notes', 'version', 'updatedAt'].includes(field)) assert.deepEqual(detail.json[field], before.json[field], `${surface}:${field}`);
            }
            const audit = await request('GET', '/api/system/audit?eventType=patient.updated&subjectType=patient&limit=100', { headers: login.webHeaders });
            assert.equal(audit.response.status, 200);
            const events = audit.json.filter(row => row.subjectRef === patientId);
            assert.equal(events.length, 1, surface); assert.deepEqual(events[0].redactedMetadata.changedFields, ['notes']);
            assert.equal(events[0].actorType, surface === 'local-v1' ? 'system' : 'user');
            if (surface === 'local-v1') assert.equal(events[0].actorRef, 'local-api');
            assert.equal(events[0].sourceSurface, surface === 'local-v1' ? 'api' : surface === 'web' ? 'web' : 'native');
            assert.ok(!JSON.stringify(events[0]).includes('forged-actor'));
            scenarioResults.push({ name: 'canonical profile dispatch', surface, updateStatus: first.response.status,
                repeatStatus: retry.response.status, patientVersion: detail.json.version, updateAuditCount: events.length });
        } finally { await cleanupPatient(patientId); }
    }
});

async function assertServerReady() {
    const response = await request('GET', '/api/v1/ambulatories', {
        headers: localApiHeaders(),
    });
    assert.equal(response.response.status, 200, `Expected ${BASE_URL}/api/v1/ambulatories to be reachable`);
}

async function resolveDefaultAmbulatoryId() {
    const response = await request('GET', '/api/v1/ambulatories', {
        headers: localApiHeaders(),
    });
    assert.equal(response.response.status, 200);
    assert.ok(Array.isArray(response.json));
    const defaultAmbulatory = response.json.find((item) => item.isDefault) ?? response.json[0];
    assert.ok(defaultAmbulatory?.id, 'Expected at least one ambulatory in the smoke database');
    return defaultAmbulatory.id;
}

async function setNetworkMode(value) {
    const networkMode = await request('PUT', '/api/settings/network.mode', {
        headers: localApiHeaders(),
        body: { value },
    });
    assert.equal(networkMode.response.status, 200);
}

async function enableHomeBaseMode() {
    await setNetworkMode('network-home-base');

    const clinicName = await request('PUT', '/api/settings/clinicName', {
        headers: localApiHeaders(),
        body: { value: 'MediFlow Network Write Smoke' },
    });
    assert.equal(clinicName.response.status, 200);
}

async function pairClient(requestedCapabilities, deviceName) {
    const pairingIntent = await request('POST', '/api/v1/network/pairing-intents', {
        body: {
            deviceName,
            clientPlatform: 'ipados',
            appVersion: '0.5.0-smoke',
            requestedCapabilities,
        },
    });
    assert.equal(pairingIntent.response.status, 201);
    const intentId = pairingIntent.json?.intentId;
    assert.ok(typeof intentId === 'string' && intentId.length > 0);

    const confirmation = await request('POST', `/api/v1/network/pairing-intents/${intentId}/confirm`, {
        headers: localApiHeaders(),
    });
    assert.equal(confirmation.response.status, 201);
    const pairedClientId = confirmation.json?.pairedClient?.clientId;
    const pairedClientToken = confirmation.json?.pairedClientToken;
    assert.ok(typeof pairedClientId === 'string' && pairedClientId.length > 0);
    assert.ok(typeof pairedClientToken === 'string' && pairedClientToken.length > 0);
    return { pairedClientId, pairedClientToken };
}

async function createSeedPatient(ambulatoryId) {
    const patientId = crypto.randomUUID();
    const suffix = patientId.replace(/-/g, '').slice(0, 13).toUpperCase();
    const response = await request('POST', '/api/v1/patients', {
        headers: localApiHeaders(),
        body: {
            id: patientId,
            firstName: 'Network',
            lastName: 'Writer',
            taxCode: syntheticTaxCode(suffix),
            ambulatoryId,
            notes: 'ENC:c3ludGhldGlj:bmV0d29yay1ob21lLWJhc2Utd3JpdGUtc21va2U=',
            isAdi: false,
            isArchived: false,
        },
    });

    assert.equal(response.response.status, 201);
    assert.equal(response.json?.id, patientId);
    return patientId;
}

async function cleanupPatient(patientId) {
    const detail = await request('GET', `/api/v1/patients/${patientId}`, {
        headers: localApiHeaders(),
    });
    if (detail.response.status !== 200) return;

    const deletion = await request('DELETE', `/api/v1/patients/${patientId}`, {
        headers: localApiHeaders(),
        body: { version: detail.json?.version },
    });
    assert.equal(deletion.response.status, 200);
}

function localApiHeaders() {
    return {
        Authorization: `Bearer ${LOCAL_API_TOKEN}`,
        'Cache-Control': 'no-store',
    };
}

function pairedHeaders(client) {
    return {
        'x-mediflow-paired-client-id': client.pairedClientId,
        'x-mediflow-paired-client-token': client.pairedClientToken,
    };
}

function readProofs() {
    const dataDir = process.env.MEDIFLOW_DATA_DIR || process.env.MEDIFLOW_NETWORK_WRITE_DATA_DIR;
    return dataDir ? { 'x-mediflow-read-proofs': storedReadProofs(path.join(dataDir, 'medical.db')) } : {};
}

async function request(method, pathname, { headers = {}, body } = {}) {
    const url = new URL(pathname, BASE_URL);
    const finalHeaders = { ...readProofs(), ...headers };
    let payload;

    if (body !== undefined) {
        finalHeaders['Content-Type'] = 'application/json';
        payload = JSON.stringify(body);
    }

    const response = await fetch(url, {
        method,
        headers: finalHeaders,
        body: payload,
    });

    const text = await response.text();
    let json = null;
    if (text.length > 0) {
        try {
            json = JSON.parse(text);
        } catch {
            json = text;
        }
    }

    return { response, json, text };
}

function resolveReportPath() {
    if (process.env.MEDIFLOW_NETWORK_WRITE_REPORT_PATH) {
        return process.env.MEDIFLOW_NETWORK_WRITE_REPORT_PATH;
    }

    const dataDir = process.env.MEDIFLOW_DATA_DIR || process.env.MEDIFLOW_NETWORK_WRITE_DATA_DIR;
    if (dataDir) {
        return path.join(dataDir, 'reports', 'network-home-base-write-report.json');
    }

    return path.join(process.cwd(), 'tmp-network-home-base-write-report.json');
}
