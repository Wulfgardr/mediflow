import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import { load } from 'js-yaml';
import { networkIngressRoutes, allowsNetworkIngress } from '../lib/security/network-ingress-policy.mjs';

test('remote ingress admits closed native and network routes, never the Web surface', () => {
    for (const [method, route] of [['GET', '/api/v1/network/node'], ['POST', '/api/auth/native/login'],
        ['GET', '/api/auth/check'], ['PUT', '/api/auth/profile'], ['POST', '/api/auth/change-pin']]) {
        assert.equal(allowsNetworkIngress(method, route), true, route);
    }
    for (const route of ['/api/auth/login', '/api/patients', '/api/settings/network.mode', '/',
        '/api/auth/setup', '/api/v1/network/patients/../../patients', '//api/v1/network/node',
        '/api/v1/network/patients/%2e%2e', '/api/v1/network/patients/a%2fb',
        '/api/v1/network/node/extra', '/api/v1/network/patients/%zz']) {
        assert.equal(allowsNetworkIngress('POST', route), false, route);
        assert.equal(allowsNetworkIngress('GET', route), false, route);
    }
    assert.equal(allowsNetworkIngress('DELETE', '/api/v1/network/node'), false);
    assert.equal(allowsNetworkIngress('DELETE', '/api/v1/network/ambulatories/amb-1'), false);
    assert.equal(allowsNetworkIngress('POST', '/api/v1/network/ambulatories/clear'), false);
});

test('declared network and native routes match their ingress and methods', () => {
    const localOnlyNetworkRoutes = new Set([
        '/api/v1/network/patients/[id]/entries/[entryId]/revisions',
        '/api/v1/network/pairing-intents',
        '/api/v1/network/pairing-intents/[intentId]/confirm',
        '/api/v1/network/pairing-clients/[clientId]',
    ]);
    const checkedLocalOnly = new Set();
    for (const directory of ['app/api/v1/network', 'app/api/auth/native']) {
        for (const relative of fs.readdirSync(directory, { recursive: true })) {
            if (!relative.endsWith('route.ts')) continue;
            const file = `${directory}/${relative}`;
            const route = `/${file.slice(4, -'/route.ts'.length)}`;
            const declaration = networkIngressRoutes.find(([path]) => path === route);
            const methods = [...fs.readFileSync(file, 'utf8').matchAll(/export (?:async )?function (GET|POST|PUT|DELETE|PATCH)\b/gu)].map(match => match[1]);
            if (localOnlyNetworkRoutes.has(route)) {
                assert.equal(declaration, undefined, route);
                for (const method of methods) {
                    const sample = route.replaceAll(/\[[^\]]+\]/gu, 'fixture');
                    assert.equal(allowsNetworkIngress(method, sample), false, `${method} ${route}`);
                }
                checkedLocalOnly.add(route);
                continue;
            }
            assert.ok(declaration, route);
            assert.deepEqual(declaration[1].split(','), methods, route);
        }
    }
    assert.deepEqual(checkedLocalOnly, localOnlyNetworkRoutes);
});

test('device administration documents the two Web session transports and the archive fence', () => {
    const spec = load(fs.readFileSync(new URL('../docs/openapi/mediflow-v1.yaml', import.meta.url), 'utf8'));
    const schemes = spec.components.securitySchemes;
    for (const operation of [
        spec.paths['/api/v1/network/pairing-intents/{intentId}/confirm'].post,
        spec.paths['/api/v1/network/pairing-clients/{clientId}'].delete,
    ]) {
        const transports = operation.security.map(group => Object.keys(group).map(key => {
            const { name, in: location } = schemes[key];
            return `${location}:${name}`;
        }).sort());
        assert.deepEqual(transports, [
            ['header:x-mediflow-web-control', 'header:x-mediflow-web-instance', 'header:x-mediflow-web-session'],
            ['cookie:mediflow_auth_control', 'cookie:mediflow_session', 'header:x-mediflow-local-client-instance'],
        ]);
        const requiredHeaders = operation.parameters.map(p => p.$ref
            ? spec.components.parameters[p.$ref.split('/').at(-1)] : p)
            .filter(p => p.in === 'header' && p.required).map(p => p.name.toLowerCase());
        assert.deepEqual(requiredHeaders.sort(), ['origin', 'sec-fetch-site', 'x-mediflow-archive-generation']);
        assert.ok(operation.responses[401] && operation.responses[403]);
    }
});

test('retired commands have no local handler or network admission and native authentication still accepts POST', () => {
    for (const suffix of [
        ...['checkup-booking', 'therapy-status', 'patient-document', 'chat-access-confirmation'].map(name => 'native/' + name),
        ...['begin', 'preview', 'execute', 'receipt', 'close', 'retire'].map(name => 'ambulatory-commands/' + name),
    ]) {
        const route = '/api/auth/' + suffix;
        assert.equal(fs.existsSync('app' + route + '/route.ts'), false, route);
        for (const method of ['GET', 'POST']) assert.equal(allowsNetworkIngress(method, route), false, route);
    }
    for (const action of ['login', 'logout']) {
        assert.equal(allowsNetworkIngress('POST', '/api/auth/native/' + action), true);
        assert.equal(allowsNetworkIngress('GET', '/api/auth/native/' + action), false);
    }
});
