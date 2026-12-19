#!/usr/bin/env node
import { syntheticTaxCode } from '../lib/patient-identity.test-support.ts';

import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { after, test } from 'node:test';
import { pairingAdminHeaders, loginWithWebAuthControl } from './web-auth-control-test-client.mjs';
import { createWebPatientFixture, LOCAL_TOKEN_READY_PATH } from './test-support/web-patient-fixture.mjs';

const BASE_URL = process.env.E2E_BASE_URL || 'http://127.0.0.1:3200';
const LOCAL_API_TOKEN = process.env.MEDIFLOW_LOCAL_API_TOKEN || 'mediflow-network-smoke-local-token';
const USERNAME = process.env.E2E_USERNAME || 'admin';
const PIN = process.env.E2E_PIN || '1234';
const web = createWebPatientFixture({ baseUrl: BASE_URL, username: USERNAME, password: PIN });
const REPORT_PATH = resolveReportPath();

const scenarioResults = [];

after(() => {
    const report = {
        generatedAt: new Date().toISOString(),
        baseUrl: BASE_URL,
        scenarios: scenarioResults,
    };

    fs.mkdirSync(path.dirname(REPORT_PATH), { recursive: true });
    fs.writeFileSync(REPORT_PATH, `${JSON.stringify(report, null, 2)}\n`);
    console.log(`[network-home-base-readonly] Report written to ${REPORT_PATH}`);
});

test('home-base read-only pairing flow works end-to-end', async () => {
    await assertServerReady();

    const ambulatoryId = await resolveDefaultAmbulatoryId();
    await enableHomeBaseMode();

    const seededPatientId = await createSeedPatient(ambulatoryId);

    try {
        const initialSession = await request('GET', '/api/v1/network/session', {
            headers: localApiHeaders(),
        });
        assert.equal(initialSession.response.status, 200);
        assert.equal(initialSession.json?.sessionState, 'network-unpaired');
        assert.equal(initialSession.json?.pairingState, 'required');

        const pairingIntent = await request('POST', '/api/v1/network/pairing-intents', {
            body: {
                deviceName: 'Desk iPad',
                clientPlatform: 'ipados',
                appVersion: '0.5.0-smoke',
                requestedCapabilities: ['network.replica.readonly-patients'],
            },
        });
        assert.equal(pairingIntent.response.status, 201);
        assert.equal(pairingIntent.json?.status, 'pending-home-base-confirmation');
        const intentId = pairingIntent.json?.intentId;
        assert.ok(typeof intentId === 'string' && intentId.length > 0);

        const pendingIntents = await request('GET', '/api/v1/network/pairing-intents', {
            headers: localApiHeaders(),
        });
        assert.equal(pendingIntents.response.status, 200);
        assert.ok(Array.isArray(pendingIntents.json));
        assert.ok(pendingIntents.json.some((intent) => intent.intentId === intentId));

        const pairingConfirmation = await request(
            'POST',
            `/api/v1/network/pairing-intents/${intentId}/confirm`,
            {
                headers: await pairingAdminHeaders(BASE_URL, USERNAME, PIN),
            },
        );
        assert.equal(pairingConfirmation.response.status, 201);
        assert.equal(pairingConfirmation.json?.status, 'paired');
        const pairedClientId = pairingConfirmation.json?.pairedClient?.clientId;
        const pairedClientToken = pairingConfirmation.json?.pairedClientToken;
        assert.ok(typeof pairedClientId === 'string' && pairedClientId.length > 0);
        assert.ok(typeof pairedClientToken === 'string' && pairedClientToken.length > 0);

        const pairedSession = await request('GET', '/api/v1/network/session', {
            headers: localApiHeaders(),
        });
        assert.equal(pairedSession.response.status, 200);
        assert.equal(pairedSession.json?.sessionState, 'network-paired-online');
        assert.equal(pairedSession.json?.pairingState, 'paired');
        assert.equal(pairedSession.json?.trustedSession, true);

        const login = await loginWithWebAuthControl(BASE_URL, { username: USERNAME, password: PIN });
        assert.equal(login.response.status, 200);
        const webHeaders = login.webHeaders;
        assert.ok(webHeaders);

        const activeAuthCheck = await request('GET', '/api/auth/check', {
            headers: webHeaders,
        });
        assert.equal(activeAuthCheck.response.status, 200);
        assert.equal(activeAuthCheck.json?.hasSession, true);

        const activeContext = await request('GET', '/api/context', {
            headers: webHeaders,
        });
        assert.equal(activeContext.response.status, 200);

        const pairedHeaders = {
            'x-mediflow-paired-client-id': pairedClientId,
            'x-mediflow-paired-client-token': pairedClientToken,
        };

        const missingSession = await request('GET', '/api/v1/network/patients', {
            headers: pairedHeaders,
        });
        assert.equal(missingSession.response.status, 401);

        const missingPairedClient = await request('GET', '/api/v1/network/patients', {
            headers: webHeaders,
        });
        assert.equal(missingPairedClient.response.status, 401);

        const patientList = await request('GET', '/api/v1/network/patients', {
            headers: {
                ...pairedHeaders,
                ...webHeaders,
            },
        });
        assert.equal(patientList.response.status, 200);
        assert.ok(Array.isArray(patientList.json));
        const listItem = patientList.json.find((patient) => patient.id === seededPatientId);
        assert.ok(listItem, 'Seeded patient should be visible through the network data plane');

        const patientDetail = await request('GET', `/api/v1/network/patients/${seededPatientId}`, {
            headers: {
                ...pairedHeaders,
                ...webHeaders,
            },
        });
        assert.equal(patientDetail.response.status, 200);
        assert.equal(patientDetail.json?.id, seededPatientId);
        assert.equal(patientDetail.json?.ambulatoryId, ambulatoryId);

        const ambulatoriesMissingClient = await request('GET', '/api/v1/network/ambulatories', {
            headers: webHeaders,
        });
        assert.equal(ambulatoriesMissingClient.response.status, 401);

        const ambulatories = await request('GET', '/api/v1/network/ambulatories', {
            headers: {
                ...pairedHeaders,
                ...webHeaders,
            },
        });
        assert.equal(ambulatories.response.status, 200);
        assert.ok(Array.isArray(ambulatories.json));
        assert.ok(
            ambulatories.json.some((amb) => amb.id === ambulatoryId),
            'Seeded ambulatory should be visible through the network scope list'
        );

        scenarioResults.push({
            name: 'home-base read-only pairing flow',
            ambulatoryId,
            patientId: seededPatientId,
            intentId,
            pairedClientId,
            loginStatus: login.response.status,
            patientListStatus: patientList.response.status,
            patientDetailStatus: patientDetail.response.status,
        });
    } finally {
        await cleanupPatient(seededPatientId);
    }
});

async function assertServerReady() {
    const response = await request('GET', LOCAL_TOKEN_READY_PATH, {
        headers: localApiHeaders(),
    });
    assert.equal(response.response.status, 200, `Expected ${BASE_URL}${LOCAL_TOKEN_READY_PATH} to be reachable`);
}

async function resolveDefaultAmbulatoryId() {
    return web.defaultAmbulatoryId();
}

async function enableHomeBaseMode() {
    const networkMode = await request('PUT', '/api/settings/network.mode', {
        headers: localApiHeaders(),
        body: { value: 'network-home-base' },
    });
    assert.equal(networkMode.response.status, 200);

    const clinicName = await request('PUT', '/api/settings/clinicName', {
        headers: localApiHeaders(),
        body: { value: 'MediFlow Network Smoke' },
    });
    assert.equal(clinicName.response.status, 200);
}

async function createSeedPatient(ambulatoryId) {
    const patientId = crypto.randomUUID();
    const suffix = patientId.replace(/-/g, '').slice(0, 13).toUpperCase();
    const response = await web.createPatient(ambulatoryId, {
        id: patientId,
        firstName: 'Network',
        lastName: 'Smoke',
        taxCode: syntheticTaxCode(suffix),
        notes: 'ENC:c3ludGhldGlj:bmV0d29yay1ob21lLWJhc2UtcmVhZG9ubHktc21va2U=',
        isAdi: false,
        isArchived: false,
    });

    assert.equal(response.response.status, 201);
    assert.equal(response.json?.id, patientId);
    return patientId;
}

async function cleanupPatient(patientId) {
    await web.deletePatient(patientId);
}

function localApiHeaders() {
    return {
        Authorization: `Bearer ${LOCAL_API_TOKEN}`,
        'Cache-Control': 'no-store',
    };
}

async function request(method, pathname, { headers = {}, body } = {}) {
    const url = new URL(pathname, BASE_URL);
    const finalHeaders = { ...headers };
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
    const dataDir = process.env.MEDIFLOW_DATA_DIR || process.env.MEDIFLOW_E2E_DATA_DIR;
    if (dataDir) {
        return path.join(dataDir, 'reports', 'network-home-base-readonly-report.json');
    }

    return path.join(process.cwd(), 'tmp-network-home-base-readonly-report.json');
}
