import assert from 'node:assert/strict';
import { loginWithWebAuthControl } from '../web-auth-control-test-client.mjs';

export const LOCAL_TOKEN_READY_PATH = '/api/system/network-overview';

async function parsed(response) {
    const text = await response.text();
    if (!text) return { response, json: null, text };
    const isJson = response.headers.get('content-type')?.includes('application/json');
    return { response, json: isJson ? JSON.parse(text) : text, text };
}

export function createWebPatientFixture({ baseUrl, username, password }) {
    let session = null;

    async function call(method, pathname, { body, ambulatoryId } = {}) {
        for (const retry of [false, true]) {
            if (!session) {
                const login = await loginWithWebAuthControl(baseUrl, { username, password });
                assert.equal(login.response.status, 200, 'Synthetic operator login must succeed');
                session = login.webHeaders;
            }
            const headers = { ...session, 'Cache-Control': 'no-store', Origin: new URL(baseUrl).origin, 'Sec-Fetch-Site': 'same-origin' };
            if (ambulatoryId) headers.Cookie = `${session.Cookie}; ambulatory_id=${ambulatoryId}`;
            if (body !== undefined) headers['Content-Type'] = 'application/json';
            const response = await fetch(new URL(pathname, baseUrl), {
                method, headers, body: body === undefined ? undefined : JSON.stringify(body),
            });
            if (response.status !== 401 || retry) return parsed(response);
            session = null;
        }
        throw new Error('unreachable');
    }

    return {
        call,
        async defaultAmbulatoryId() {
            const { response, json } = await call('GET', '/api/ambulatories');
            assert.equal(response.status, 200);
            assert.ok(Array.isArray(json));
            const chosen = json.find(item => item.isDefault) ?? json[0];
            assert.ok(chosen?.id, 'Expected at least one ambulatory in the synthetic database');
            return chosen.id;
        },
        createPatient(ambulatoryId, body) {
            return call('POST', '/api/patients', { body, ambulatoryId });
        },
        readPatient(patientId) {
            return call('GET', `/api/patients/${encodeURIComponent(patientId)}`);
        },
        async deleteActiveRecords(resource, patientId) {
            const list = await call('GET', `/api/${resource}?patientId=${encodeURIComponent(patientId)}`);
            if (list.response.status !== 200 || !Array.isArray(list.json)) return;
            for (const record of list.json) {
                if (!record?.id || record.deletedAt) continue;
                const deletion = await call('DELETE', `/api/${resource}/${encodeURIComponent(record.id)}`,
                    { body: { version: record.version } });
                assert.equal(deletion.response.status, 200);
            }
        },
        async deletePatient(patientId) {
            const detail = await call('GET', `/api/patients/${encodeURIComponent(patientId)}`);
            if (detail.response.status !== 200) return;
            const deletion = await call('DELETE', `/api/patients/${encodeURIComponent(patientId)}`,
                { body: { version: detail.json?.version } });
            assert.equal(deletion.response.status, 200);
        },
    };
}
