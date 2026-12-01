import { createServer } from 'node:http';
import { once } from 'node:events';
import { existsSync, writeFileSync } from 'node:fs';
import { installNetworkPatientCookieFixture, syntheticNetworkPatientAuthority } from '../lib/network-patient-authority-test-fixture.ts';

const dir = process.env.MEDIFLOW_DATA_DIR;
if (!dir?.startsWith('/private/tmp/wul-1029-paired-replay.')) throw new Error('Synthetic checkout required');
const cookies = { cookies: new Map([['ambulatory_id', 'scope-a']]) };
installNetworkPatientCookieFixture(dir, cookies);
const { dbServer, openDbServer } = await import('../lib/db-server.ts');
const { ambulatories, patients, patientsToAmbulatories } = await import('../lib/schema.ts');
const { initializeTerritorialPacks } = await import('../lib/territorial-pack-store.ts');
openDbServer();
openDbServer().transaction(() => initializeTerritorialPacks(openDbServer(), 'existing')).immediate();
dbServer.insert(ambulatories).values({ id: 'scope-a', name: 'Synthetic scope', isDefault: true }).run();
const authority = syntheticNetworkPatientAuthority(dbServer, 'scope-a', {
    capabilities: [
        'network.replica.readonly-service-prescriptions', 'network.replica.write-service-prescriptions',
        'network.replica.readonly-therapies', 'network.replica.write-therapies',
        'network.replica.readonly-clinical-diary', 'network.replica.write-clinical-diary'
    ]
});
if (!authority.session) throw new Error('Synthetic native session could not be issued');
cookies.cookies.set('mediflow_session', authority.session.id);

const root = '/api/v1/network';
const domains = new Map([
    [root + '/service-prescriptions', await import('../app/api/v1/network/service-prescriptions/route.ts')],
    [root + '/service-prescription-items', await import('../app/api/v1/network/service-prescription-items/route.ts')],
    [root + '/patients/p1/therapies', await import('../app/api/v1/network/patients/[id]/therapies/route.ts')],
    [root + '/patients/p1/entries', await import('../app/api/v1/network/patients/[id]/entries/route.ts')]
]);
const completePath = root + '/service-prescriptions/complete';
if (existsSync(new URL('../app/api/v1/network/service-prescriptions/complete/route.ts', import.meta.url))) {
    domains.set(completePath, await import('../app/api/v1/network/service-prescriptions/complete/route.ts'));
}
let firstCompletePost = true;
dbServer.insert(patients).values({ id: 'p1', firstName: 'Synthetic', lastName: 'Patient', taxCode: 'SYNTHETIC' }).run();
dbServer.insert(patientsToAmbulatories).values({ patientId: 'p1', ambulatoryId: 'scope-a' }).run();

let firstEntryPost;
const server = createServer(async (req, res) => {
    try {
        const url = new URL(req.url, 'http://127.0.0.1');
        if (url.pathname === '/_synthetic/audit') {
            const rows = dbServer.$client.prepare('SELECT event_type AS action, count(*) AS count FROM audit_events GROUP BY event_type').all();
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify(Object.fromEntries(rows.map(row => [row.action, row.count]))));
            return;
        }
        const route = domains.get(url.pathname)?.[req.method];
        if (!route) { res.writeHead(404).end(); return; }
        const chunks = [];
        for await (const chunk of req) chunks.push(chunk);
        const headers = new Headers(authority.request.headers);
        headers.set('content-type', 'application/json');
        headers.set('x-mediflow-source-surface', 'native');
        if (req.method === 'POST' && url.pathname === root + '/patients/p1/entries') {
            const payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
            if (firstEntryPost) console.log('DIARY_RETRY', JSON.stringify({
                sameId: payload.id === firstEntryPost.id,
                titleResealed: payload.title !== firstEntryPost.title,
                contentResealed: payload.content !== firstEntryPost.content,
            }));
            firstEntryPost ??= payload;
        }
        const webRequest = new Request(url, { method: req.method, headers,
            body: req.method === 'POST' ? Buffer.concat(chunks) : undefined });
        const injectFailure = url.pathname === completePath && req.method === 'POST' && firstCompletePost;
        if (injectFailure) {
            firstCompletePost = false;
            dbServer.$client.exec("CREATE TRIGGER synthetic_second_item_fault BEFORE INSERT ON service_prescription_items WHEN NEW.ordinal = 2 BEGIN SELECT RAISE(ABORT, 'synthetic rollback fixture'); END");
        }
        let response;
        try {
            response = await route(webRequest, { params: Promise.resolve({ id: 'p1' }) });
        } finally {
            if (injectFailure) dbServer.$client.exec('DROP TRIGGER synthetic_second_item_fault');
        }
        const body = await response.text();
        console.log(req.method, url.pathname, response.status, response.status >= 400 ? body : '');
        res.writeHead(response.status, { 'content-type': 'application/json' }).end(body);
    } catch (error) {
        console.error(error);
        res.writeHead(500).end();
    }
});
server.listen(0, '127.0.0.1');
await once(server, 'listening');
writeFileSync(process.env.MF_BRIDGE_PORT_FILE, String(server.address().port));
