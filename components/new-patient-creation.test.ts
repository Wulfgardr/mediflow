import assert from 'node:assert/strict';
import test, { type TestContext } from 'node:test';
import * as identity from '../lib/patient-identity.ts';
import { element, find, flatten, mountContract, text } from './settings/settings-presentation.test-support.ts';

function call(value: unknown, ...args: unknown[]): unknown {
    assert.ok(typeof value === 'function');
    return value(...args);
}
type Row = { id: string; patientId?: string; title?: string; firstName?: string; allergies?: unknown };
const data = { firstName: 'Qax', lastName: 'Sintetica', identifierType: 'none', taxCode: '',
    checkups: [{ date: '2027-01-10', title: 'Controllo pressione' }, { date: '2027-02-10', title: 'Esami' }] };

function creation(t: TestContext) {
    const patients = new Map<string, Row>(), checkups = new Map<string, Row>();
    const routes: string[] = [], toasts: string[] = [];
    const net = { losePatient: false, loseDirectory: false, refusePatient: false, delayDirectory: false, failCheckups: 0, routes, toasts };
    t.mock.method(console, 'error', () => {});
    const mounted = mountContract('app/patients/new/page.tsx', 'default', {
        imports: {
            '@/lib/patient-identity': identity, uuid: { v4: () => crypto.randomUUID() },
            'next/navigation': { useRouter: () => ({ push: (to: string) => net.routes.push(to), replace: (to: string) => net.routes.push(to) }), useSearchParams: () => new URLSearchParams('da=ricerca') },
            '@/lib/db': { db: {
                getSessionReadSignal: () => new AbortController().signal,
                patients: { add: async (row: Row) => {
                    if (net.refusePatient) throw new Error('500');
                    if (patients.has(row.id)) throw new Error('409');
                    patients.set(row.id, row);
                    if (net.losePatient) throw new Error('risposta persa');
                } },
                checkups: {
                    query: ({ patientId }: Row) => ({ toArray: async () => [...checkups.values()].filter(row => row.patientId === patientId) }),
                    bulkPut: async (rows: Row[]) => {
                        for (const row of rows) {
                            if (net.failCheckups && checkups.size >= net.failCheckups - 1) throw new Error('500');
                            if (checkups.has(row.id)) throw new Error('409');
                            checkups.set(row.id, row);
                        }
                    },
                },
            } },
            '@/lib/workspace-patient-directory': { readWorkspacePatientDirectory: async () => {
                if (net.loseDirectory) throw new Error('elenco non letto');
                return net.delayDirectory ? [] : [...patients.values()];
            } },
            '@/components/privacy-blur': { default: (props: Record<string, unknown>) => element('privacy-blur', props) },
            '@/components/patient-form': { default: (props: Record<string, unknown>) => element('patient-form', props) },
            '@/components/dossier-import-panel': { DossierNewPatientImport: () => null },
            '@/components/runtime-twin-design': { useRuntimeTwinDesign: () => ({ pendingVoice: false }), useRuntimeTwinPendingForm: () => {} },
            '@/lib/patient-creation-focus': { focusPatientCreationTarget: () => {} },
            '@/components/ui/toast-provider': { useToast: () => ({ showToast: ({ title }: { title: string }) => net.toasts.push(title) }) },
            '@/components/ui/confirm-dialog': { useConfirm: () => async ({ title }: { title: string }) => { net.toasts.push(title); return { confirmed: false }; } },
            '@/components/kree8/kree8-workspace-shell': { Kree8WorkspaceShell: ({ children }: { children: unknown }) => children },
        },
        globals: { window: { location: { hash: '' } }, console },
    });
    const forms = () => flatten(find(mounted.render(), node => 'hidden' in node.props && node.type === 'div')).filter(node => node.type === 'patient-form');
    const unfinished = () => flatten(mounted.render()).some(node => node.props.role === 'alert');
    const press = async (label: string) => {
        call(find(mounted.render(), node => node.type === 'button' && text(node).trim() === label).props.onClick);
        await new Promise(resolve => setImmediate(resolve));
    };
    return {
        patients, checkups, net, press, forms, shown: () => text(mounted.render()).replace(/\s+/gu, ' '),
        submit: (changes = {}) => call(forms()[0]!.props.onSubmit, { ...data, ...changes }),
        unfinished, covered: () => flatten(mounted.render()).filter(node => node.type === 'privacy-blur').map(node => text(node)),
        focusesNotice: () => {
            let focused = false;
            call(find(mounted.render(), node => node.props.role === 'alert').props.ref, { focus() { focused = true; } });
            return focused;
        },
        async retry() { await (unfinished() ? press('Riprova') : this.submit()); },
    };
}

test('scheda creata e controlli falliti: riprova completa la stessa scheda senza una seconda persona', async t => {
    for (const failCheckups of [1, 2]) {
        const page = creation(t);
        page.net.failCheckups = failCheckups;
        await page.submit();
        assert.match(page.shown(), /Scheda creata.*Sintetica Qax.*Controlli non confermati.*Controllo pressione.*Esami/u);
        assert.deepEqual(page.covered(), ['Sintetica Qax', 'Controllo pressione', 'Esami']);
        await page.retry();
        page.net.failCheckups = 0;
        await page.retry();
        const [patient] = [...page.patients.keys()];
        assert.equal(page.patients.size, 1);
        assert.deepEqual([...page.checkups.values()].map(row => [row.patientId, row.title]), [[patient, 'Controllo pressione'], [patient, 'Esami']]);
        assert.deepEqual(page.net.routes, [`/patients/${patient}/modules`]);
    }
});

test('risposta persa alla creazione: riprova non crea una seconda persona', async t => {
    for (const loseDirectory of [false, true]) {
        const page = creation(t);
        page.net.losePatient = true;
        page.net.loseDirectory = loseDirectory;
        await page.submit();
        assert.equal(page.unfinished(), loseDirectory);
        page.net.losePatient = page.net.loseDirectory = false;
        if (!page.net.routes.length) await page.retry();
        assert.equal(page.patients.size, 1);
        assert.equal(page.checkups.size, 2);
        assert.equal(page.net.routes.length, 1);
    }
});

test('creazione rifiutata: il modulo resta aperto e il nuovo invio crea una sola scheda', async t => {
    const page = creation(t);
    page.net.refusePatient = true;
    await page.submit();
    assert.deepEqual(page.net.toasts, ['Errore durante il salvataggio']);
    assert.equal(page.unfinished(), false);
    page.net.refusePatient = false;
    await page.submit();
    assert.equal(page.patients.size, 1);
    assert.equal(page.checkups.size, 2);
});

const taxCode = { identifierType: 'cf', taxCode: 'CODICE-SINTETICO' };
for (const [label, identifier] of [['senza codice', {}], ['con codice fiscale', taxCode]] as const) {
    test(`${label}: i dati corretti dopo una risposta persa non passano per salvati`, async t => {
        for (const failCheckups of [0, 1]) {
            const page = creation(t);
            page.net.losePatient = page.net.delayDirectory = true;
            await page.submit({ ...identifier, allergies: [] });
            assert.equal(page.unfinished(), false);
            page.net.losePatient = page.net.delayDirectory = false;
            page.net.failCheckups = failCheckups;
            await page.submit({ ...identifier, allergies: ['penicillina'] });
            page.net.failCheckups = 0;
            if (failCheckups) await page.press('Riprova');
            const [patient] = [...page.patients.values()];
            assert.equal(page.patients.size, 1);
            assert.deepEqual(patient!.allergies, []);
            assert.equal(page.checkups.size, 2);
            assert.deepEqual(page.net.routes, []);
            assert.match(page.shown(), /ultime modifiche potrebbero mancare/u);
            assert.equal(page.forms()[0]!.props.disabled, true);
            assert.equal(page.focusesNotice(), true);
            await page.press('Modifica la scheda');
            assert.deepEqual(page.net.routes, [`/patients/${patient!.id}/edit`]);
        }
    });

    test(`${label}: gli stessi dati inviati di nuovo completano la scheda senza avvisi`, async t => {
        const page = creation(t);
        page.net.losePatient = page.net.delayDirectory = true;
        await page.submit(identifier);
        page.net.losePatient = page.net.delayDirectory = false;
        await page.submit(identifier);
        assert.equal(page.patients.size, 1);
        assert.equal(page.unfinished(), false);
        assert.deepEqual(page.net.routes, [`/patients/${[...page.patients.keys()][0]}/modules`]);
        assert.deepEqual(page.net.toasts, ['Errore durante il salvataggio']);
    });
}

test('creazione rifiutata, dati corretti e controlli falliti: la scheda creata ha già le correzioni', async t => {
    const page = creation(t);
    page.net.refusePatient = true;
    await page.submit({ allergies: [] });
    page.net.refusePatient = false;
    page.net.failCheckups = 1;
    await page.submit({ allergies: ['penicillina'] });
    page.net.failCheckups = 0;
    await page.press('Riprova');
    assert.deepEqual([...page.patients.values()].map(row => row.allergies), [['penicillina']]);
    assert.equal(page.net.routes.length, 1);
});
