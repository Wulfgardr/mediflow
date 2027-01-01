import { inputFile } from '../lib/dossier-pending-selection.ts';
import * as preparedParser from '../lib/domain/documents/dossier-prepared.ts';
import * as session from '../lib/document-dossier-session.ts';
import { dossierCreationSource } from '../lib/dossier-backup-gate.ts';
import { evaluateDossierGroupIdentity, excludedProfessionalCode, isWrittenOutcome } from '../lib/domain/documents/dossier-import.ts';
import { syntheticTaxCode } from '../lib/patient-identity.test-support.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import * as reportWait from '../lib/report-wait.ts';
import * as identity from '../lib/patient-identity.ts';
import * as formatCount from '../lib/format-count.ts';
import { find, flatten, mountContract, text, type TestNode } from './settings/settings-presentation.test-support.ts';

type Guard = { isCurrent: () => boolean; patientId?: string; confirmed?: boolean; selection?: { attachment: { id: string; currentness: { revision: number } } }[] };
const person = (id: string, firstName: string) => ({ id, firstName, lastName: 'Sintetica', taxCode: '', birthDate: '1980-01-01', diagnoses: [], exemptions: [] });
const A = person('a', 'Qax'), B = person('b', 'Qaw'), C = person('c', 'Qav');
const settled = async () => { for (let turn = 0; turn < 12; turn++) await new Promise(resolve => setImmediate(resolve)); };
const nothing = () => null;

function call(value: unknown, ...args: unknown[]): unknown {
    assert.ok(typeof value === 'function');
    return value(...args);
}

type Options = { exclusions?: boolean; staged?: boolean; reading?: Promise<void>; scope?: Promise<void>; patients?: typeof A[]; archived?: typeof A; missing?: boolean; broken?: boolean; unlisted?: boolean; coded?: boolean; second?: boolean; bulk?: { step: string; attachmentId?: string } | null };
async function workspace(initialPatientId: string | null = A.id, options: Options = {}) {
    const net = { preparations: new Array<string | null>(), inventories: 0, settled: 0, serial: 0, patients: options.patients ?? [A, B], reads: new Array<string>(), reading: options.reading ?? Promise.resolve(), writing: Promise.resolve(), saves: new Array<Guard>(),
        confirming: Promise.resolve(true), withdrawing: Promise.resolve<object | null>({ revision: 2 }), withdrawals: new Array<Guard>(), learning: Promise.resolve(new Set<string>()) };
    const group = { key: 'g', sources: [{ key: 's', sha256: 'sha', status: 'ready', fileName: 'referto.pdf', relativePath: 'referto.pdf', taxCodes: options.coded ? [{ value: syntheticTaxCode(903), role: 'patient_cf', checksumValid: true }] : [], facts: [],
        classification: { reason: '' }, extraction: { state: 'stored_only' }, file: {} }] };
    if (options.exclusions) {
        const [source] = group.sources;
        assert.ok(source);
        const blocked = { ...source, key: 'conflict', sha256: 'sha-conflict', admission: { status: 'blocked', code: 'identity_conflict' } };
        group.sources.push({ ...source, key: 'stored', sha256: 'sha-stored', status: 'already_imported' }, blocked);
    }
    const document = (id: string) => ({ attachment: { id: `doc-${id}`, patientId: id, currentness: { revision: 1, freshnessEpoch: 1 } }, record: { source: { sha256: 'sha', fileName: 'referto.pdf' }, facts: options.bulk === undefined ? [] : [{ origin: 'prepared' }] } });
    const write = async (_ports: unknown, input: Guard) => {
        net.saves.push(input);
        await net.writing;
        if (!input.isCurrent()) throw new session.DossierAbortedError();
        return { applied: [], outcomes: [] };
    };
    const stub = (...names: string[]) => Object.fromEntries(names.map(name => [name, nothing]));
    let content: unknown;
    const mounted = mountContract('components/dossier-import-panel.tsx', 'default', {
        props: { initialPatientId },
        imports: {
            '@/lib/patient-identity': identity, '@/lib/format-count': formatCount, '@/lib/report-wait': reportWait,
            'react-dom': { flushSync: (run: () => void) => run() },
            '@/lib/domain/documents/dossier-admission': { DOSSIER_ADMISSION_LABEL: {} },
            '@/components/dossier-separation': stub('DossierSeparation'),
            '@/components/dossier-evidence': stub('DossierEvidenceText', 'splitDossierPassage'),
            '@/components/kree8/kree8-workspace-shell': { Kree8WorkspaceShell: ({ children }: { children: unknown }) => { content = children; return null; } },
            '@/components/privacy-blur': { default: 'privacy-blur' },
            './dossier-cda-evidence': stub('DossierCdaEvidence'),
            '@/lib/domain/documents/dossier-cda-facts': stub('cdaFactIsSupported', 'dossierCdaReferences'),
            '@/components/ui/confirm-dialog': { useConfirm: () => async () => ({ confirmed: await net.confirming }) },
            './dossier-acquisition-review': stub('DossierAcquisitionReview'),
            './dossier-acquisition-coverage': { dossierReviewCoverage: () => ({ complete: false, gaps: [] }) },
            './dossier-acquisition-presentation': stub('acquisitionEvidence'),
            './dossier-source-button': stub('DossierSourceButton'),
            './report-wait-choice': stub('PatientReportWaits', 'ReportWaitChoice'),
            '@/components/security-provider': { useSecurity: () => ({ isAuthenticated: true, isLocked: false, user: { id: 'medico' }, authRecoveryState: 'ready' }) },
            '@/components/patient-document-create': { default: nothing },
            '@/components/dossier-batch-patients': { default: 'batch' },
            '@/lib/dossier-batch-patients': { dossierBatchProposals: () => [] },
            '@/lib/dossier-batch-patient-client': { readDossierBatchScope: async () => { await options.scope; return 'ambito'; } },
            '@/components/first-visit-recorder': stub('FirstVisitRecorder'),
            '@/components/dossier-backup-proposal': { ...stub('DossierBackupProposal'), dossierBackupProposed: () => false },
            '@/lib/dossier-backup-gate': { dossierCreationSource },
            '@/lib/dossier-new-patient-entry': { dossierCreationCandidates: (value: typeof group) => value.sources },
            '@/lib/db': { db: { getSessionReadSignal: () => new AbortController().signal, isKeySet: () => true } },
            '@/lib/document-dossier-ports': { createDossierPorts: () => ({ listPatients: async () => { if (options.unlisted && net.inventories) throw new Error('elenco'); return net.patients; }, getPatient: async (id: string) =>
                net.patients.find(patient => patient.id === id) ?? (options.archived?.id === id ? options.archived : undefined) }) },
            '@/lib/hooks/use-report-waits': { useReportWaits: () => ({ open: [], settled: [] }), unconfirmedReportWaits: () => '', settleAcquiredWaits: async () => '' },
            '@/lib/document-dossier-session': {
                ...session,
                buildDossierInventory: async (_ports: object, _files: unknown, { prepared }: { prepared: preparedParser.PreparedExtraction | null }) => {
                    net.inventories++;
                    net.preparations.push(prepared?.preparedAt ?? null);
                    return options.second ? [group, { ...group, key: 'g2', sources: [{ ...group.sources[0], key: 's2' }] }] : [group];
                },
                acquireDossierGroup: write, dossierGroupDestination: (_group: object, _patients: object, link?: string) => link ?? '',
                dossierImportedShas: async () => net.learning, evaluateDraftGroupIdentity: (value: { sources: Parameters<typeof evaluateDossierGroupIdentity>[0] }, patients: typeof A[], linked: string | null) => evaluateDossierGroupIdentity(value.sources, patients, linked),
                loadDossierAcquisition: async () => null,
                loadPatientDossier: async (_ports: object, id: string) => {
                    net.reads.push(id); const serial = ++net.serial;
                    await net.reading;
                    if (options.broken) throw new Error('lettura');
                    if (options.missing || !net.patients.some(patient => patient.id === id) && options.archived?.id !== id) return null;
                    return { serial, patient: [A, B, C].find(item => item.id === id), documents: [document(id)], invalidDocuments: 0, assessments: new Map(), exemptionCodes: new Set() };
                },
                saveDossierReview: write, applyDossierDocument: write, acceptVerifiedAndApply: async (ports: unknown, input: Guard) => {
                    await write(ports, input);
                    return { accepted: 2, alreadyPresent: 0, superseded: 0, setAside: 0, leftPending: 1, skipped: 1, unverified: options.bulk,
                        applied: options.bulk ? [] : [{ attachmentId: 'doc-a', outcomes: [{ outcome: 'applied' }, { outcome: 'rejected' }], partial: true }] };
                },
                withdrawDossierAcquisition: async (_ports: unknown, input: Guard) => { net.withdrawals.push(input); return net.withdrawing; },
            },
            '@/lib/domain/documents/dossier-import': { DOSSIER_FACT_KIND_LABELS: {}, DOSSIER_GAP_LABELS: {}, excludedProfessionalCode, isWrittenOutcome,
                buildDossierReceipt: () => ({ measuredStoredBytes: {} }) },
            '@/lib/domain/documents/dossier-prepared': preparedParser,
            '@/lib/ai-labels': {},
            '@/lib/dossier-pending-selection': { inputFile, stagedDossierSelection: (id: string) => options.staged && id === A.id ? { patientId: id, files: [], declaredTaxCode: '', unread: 0 } : null, settleDossierSelection: () => { net.settled++; } },
            '@/lib/dossier-folder-settlement': {},
            '@/lib/territorial-pack-client': { useTerritorialPacks: () => ({ lombardy: false }) },
            '@/components/fse-folder-button': { default: nothing },
            './diagnosis-code-choice': stub('DiagnosisCodeChoice'),
        },
        globals: { Error, window: { addEventListener: nothing, removeEventListener: nothing }, console },
    });
    const draw = () => {
        mounted.render();
        const [folder] = flatten(content);
        const [active] = flatten(call(folder?.type, folder?.props));
        return call(active?.type, active?.props);
    };
    const named = (name: string) => (node: TestNode) => typeof node.type === 'function' && node.type.name === name;
    const review = () => flatten(draw()).find(named('DossierReview'));
    const person = () => {
        const view = review()?.props.view;
        return [A, B, C].find(item => typeof view === 'object' && view !== null && 'patient' in view && view.patient === item);
    };
    const opened = () => {
        const node = review();
        assert.ok(node);
        return { reload: () => call(node.props.reload), tree: call(node.type, node.props) };
    };
    draw();
    for (const effect of [...mounted.effects]) effect();
    await settled();
    return {
        net, draw, person, opened, serial: () => {
            const view = review()?.props.view;
            return typeof view === 'object' && view && 'serial' in view ? view.serial : undefined;
        },
        document: () => find(opened().tree, named('DossierDocument')).props,
        pick: (label: string, id: string) => call(find(draw(), node => named('PatientPicker')(node) && node.props.label === label).props.onChange, id),
        files: () => call(find(draw(), node => node.props['data-testid'] === 'dossier-files').props.onChange,
            { currentTarget: { files: [{ name: 'altro.pdf', size: 1, type: 'application/pdf', lastModified: 1 }], value: '' } }),
        refresh: () => call(find(draw(), node => node.type === 'batch').props.onCreated, {}),
    };
}
type Workspace = Awaited<ReturnType<typeof workspace>>;
const departures: [string, (page: Workspace) => unknown][] = [
    ['cambia la scheda della revisione', page => page.pick('Scheda', B.id)],
    ['svuota la scheda della revisione', page => page.pick('Scheda', '')],
    ['cambia la scheda di destinazione', page => page.pick('Scheda di destinazione', B.id)],
    ['sceglie altri file', page => page.files()],
    ['la scheda non è più nell’elenco', async page => { page.net.patients = [B]; await page.refresh(); }],
];

async function ready() {
    const page = await workspace(null);
    page.files();
    await settled();
    page.pick('Scheda', A.id);
    await settled();
    assert.equal(page.person(), A);
    return page;
}

for (const [name, leave] of departures) {
    test(`${name}: la revisione aperta si annulla e una scrittura in attesa si ferma`, async () => {
        for (const start of [
            (page: Workspace) => call(page.document().onSave, (record: unknown) => record),
            (page: Workspace) => call(page.document().onApply),
        ]) {
            const page = await ready();
            const writing = Promise.withResolvers<void>();
            page.net.writing = writing.promise;
            void start(page);
            const reads = page.net.reads.filter(id => id === A.id).length;
            await leave(page);
            await settled();
            assert.equal(page.net.saves[0]?.isCurrent(), false);
            writing.resolve();
            await settled();
            assert.equal(page.net.reads.filter(id => id === A.id).length, reads);
            assert.notEqual(page.person(), A);
        }
    });

    test(`${name}: una rilettura tardiva non riporta la revisione precedente`, async () => {
        const page = await ready();
        const { reload } = page.opened();
        const reading = Promise.withResolvers<void>();
        page.net.reading = reading.promise;
        void reload();
        await leave(page);
        const reads = page.net.reads.length;
        void reload();
        await settled();
        assert.equal(page.net.reads.length, reads);
        reading.resolve();
        await settled();
        assert.notEqual(page.person(), A);
    });
}

test('la revisione mostra sempre il nome della persona, coperto in modalità riservata', async () => {
    const page = await workspace();
    const line = find(page.draw(), node => node.props['data-testid'] === 'dossier-review-patient');
    assert.match(text(line), /Sintetica Qax/u);
    assert.match(text(find(line, node => node.type === 'privacy-blur')), /Sintetica Qax/u);
});

for (const error of [
    new session.DossierReviewNotice('Inserisci a mano una data di inizio valida, entro oggi.'),
    new session.DossierStaleError(),
    new session.DossierWriteInFlight(),
    new session.DossierArtifactTooLarge(),
    new session.DossierAdmissionBlocked({ status: 'blocked', code: 'identity_conflict' }),
]) {
    test('la revisione conserva l’avviso specifico per ' + error.constructor.name, async () => {
        const page = await ready();
        page.net.writing = Promise.reject(error);
        await call(page.document().onSave, (record: unknown) => record);
        await settled();
        const notices = flatten(page.draw()).filter(node => node.props.role === 'alert').map(node => text(node)).join(' ');
        assert.ok(notices.includes(error.message), notices);
        assert.doesNotMatch(notices, /Salvataggio non verificato/u);
        assert.equal(page.net.saves.length, 1);
        assert.equal(page.person(), A);
    });
}

test('una risposta interna non prova il salvataggio della revisione e non viene mostrata', async () => {
    const page = await ready();
    page.net.writing = Promise.reject(new Error('DEMO_INTERNAL_ERROR'));
    await call(page.document().onSave, (record: unknown) => record);
    await settled();
    const notices = flatten(page.draw()).filter(node => node.props.role === 'alert').map(node => text(node)).join(' ');
    assert.doesNotMatch(notices, /DEMO_INTERNAL_ERROR/u);
    assert.match(notices, /Salvataggio non verificato. Rileggi il dossier/u);
    assert.equal(page.net.saves.length, 1);
    assert.equal(page.person(), A);
});

test('senza un cambio la revisione resta aperta e salva', async () => {
    const page = await ready();
    await call(page.document().onSave, (record: unknown) => record);
    await settled();
    assert.deepEqual([page.net.saves.length, page.net.reads], [1, [A.id, A.id]]);
    assert.equal(page.person(), A);
});

const alerts = (page: Workspace) => flatten(page.draw()).filter(node => node.props.role === 'alert').map(node => text(node)).join(' ');

for (const [name, leave] of departures) {
    test(`${name}: il ritiro confermato dopo non parte per la scheda precedente`, async () => {
        const page = await ready();
        const confirming = Promise.withResolvers<boolean>();
        page.net.confirming = confirming.promise;
        call(page.document().onWithdraw);
        await leave(page); await settled();
        confirming.resolve(true); await settled();
        assert.equal(page.net.withdrawals.length, 0);
        assert.notEqual(page.person(), A);
    });
}

for (const lost of [false, true]) test(`la risposta ${lost ? 'persa' : 'tardiva'} di un ritiro non compare sulla scheda aperta dopo`, async () => {
    const page = await ready();
    const withdrawing = Promise.withResolvers<object | null>();
    page.net.withdrawing = withdrawing.promise;
    call(page.document().onWithdraw); await settled();
    page.pick('Scheda', B.id); await settled();
    const reads = page.net.reads.length;
    if (lost) withdrawing.reject(new Error('rete')); else withdrawing.resolve(null);
    await settled();
    assert.deepEqual([page.person(), page.net.withdrawals.length, page.net.reads.length, alerts(page)], [B, 1, reads, '']);
});

test('un ritiro senza risposta resta da verificare e non si ripete', async () => {
    const page = await ready();
    page.net.withdrawing = Promise.reject(new Error('rete'));
    call(page.document().onWithdraw); await settled();
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    assert.deepEqual([page.net.withdrawals.length, page.net.reads.length, page.person()], [1, 2, A]);
});

test('una creazione conclusa dopo la scelta di altri file non collega i nuovi documenti', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    call(creationForm(page).props.onStart, 's');
    const late = creationForm(page).props.onCreated;
    page.files(); await settled();
    page.net.patients = [A, B, C];
    await call(late, C.id); await settled();
    assert.equal(find(page.draw(), node => node.props.label === 'Scheda di destinazione').props.value, '');
    assert.equal(creationForm(page).props.creating, null);
    assert.equal(alerts(page), '');
});

test('un salvataggio riuscito toglie l’avviso del tentativo precedente', async () => {
    const page = await ready();
    page.net.writing = Promise.reject(new Error('rete'));
    await call(page.document().onSave, (record: unknown) => record); await settled();
    assert.match(alerts(page), /Salvataggio non verificato/u);
    page.net.writing = Promise.resolve();
    await call(page.document().onSave, (record: unknown) => record); await settled();
    assert.equal(alerts(page), '');
});

test('la rilettura riuscita toglie l’avviso di un esito da verificare', async () => {
    const page = await ready();
    page.net.withdrawing = Promise.reject(new Error('rete'));
    call(page.document().onWithdraw); await settled();
    call(page.document().onReload); await settled();
    assert.equal(alerts(page), '');
});

for (const [name, leave] of [
    ['un’altra destinazione', (page: Workspace) => page.pick('Scheda di destinazione', B.id)],
    ['altri file', (page: Workspace) => page.files()],
] as const) test(`l’errore di lettura della destinazione precedente non compare dopo ${name}`, async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const learning = Promise.withResolvers<Set<string>>();
    page.net.learning = learning.promise;
    page.pick('Scheda di destinazione', A.id);
    page.net.learning = Promise.resolve(new Set());
    leave(page); await settled();
    learning.reject(new Error('rete')); await settled();
    assert.equal(alerts(page), '');
});

for (const present of [true, false]) test(`dopo il ritorno alla stessa scheda vale l’ultima lettura, presente: ${present}`, async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const previous = Promise.withResolvers<Set<string>>();
    page.net.learning = previous.promise;
    page.pick('Scheda di destinazione', A.id);
    page.net.learning = Promise.resolve(new Set());
    page.pick('Scheda di destinazione', B.id); await settled();
    page.net.learning = Promise.resolve(new Set(present ? ['sha'] : []));
    page.pick('Scheda di destinazione', A.id); await settled();
    const known = () => flatten(page.draw()).some(node => node.props['data-testid'] === 'dossier-known');
    assert.equal(known(), present);
    previous.resolve(new Set(present ? [] : ['sha'])); await settled();
    assert.equal(known(), present);
});

test('l’errore di lettura della destinazione corrente resta visibile', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    page.net.learning = Promise.reject(new Error('rete'));
    page.pick('Scheda di destinazione', A.id); await settled();
    assert.match(alerts(page), /Documenti della scheda non leggibili/u);
});

const actions = (page: Workspace) => {
    const node = flatten(page.draw()).find(item => typeof item.props.children === 'function' && 'patientId' in item.props && 'choices' in item.props);
    assert.ok(node);
    return call(node.props.children, {});
};
const saveOf = (page: Workspace) => find(actions(page), item => typeof item.props.onClick === 'function').props.onClick;

test('selezione in attesa, preparata per A non parte se durante la lettura si passa a B', async () => {
    const reading = Promise.withResolvers<void>();
    const page = await workspace(A.id, { staged: true, reading: reading.promise });
    page.pick('Scheda', B.id);
    reading.resolve(); await settled();
    assert.equal(page.net.inventories, 0);
    assert.equal(page.net.settled, 0);
    assert.equal(page.person(), B);
});
test('selezione in attesa, senza cambio parte una volta e viene consumata', async () => {
    const page = await workspace(A.id, { staged: true });
    assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [1, 1, A]);
});
test('ritorno alla prima scheda, la prima lettura di A arriva per ultima e non sostituisce la seconda', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const first = Promise.withResolvers<void>(); page.net.reading = first.promise;
    page.pick('Scheda', A.id);
    page.net.reading = Promise.resolve();
    page.pick('Scheda', B.id);
    page.pick('Scheda', A.id); await settled();
    const shown = page.serial(); assert.ok(shown);
    first.resolve(); await settled();
    assert.equal(page.serial(), shown);
});
test('una scheda assente dall’elenco non resta in revisione', async () => {
    const page = await workspace(A.id, { patients: [B] });
    assert.equal(page.person(), undefined);
});
test('la scheda assente non consuma la selezione preparata', async () => {
    const page = await workspace(A.id, { patients: [B], staged: true });
    assert.deepEqual([page.net.inventories, page.net.settled], [0, 0]);
});
test('un elenco tardivo non chiude la scheda creata dopo né ferma la sua scrittura', async () => {
    const scope = Promise.withResolvers<void>();
    const page = await workspace(null, { patients: [A], scope: scope.promise });
    page.net.patients = [A, C];
    page.files(); await settled();
    page.pick('Scheda', C.id); await settled();
    const writing = Promise.withResolvers<void>(); page.net.writing = writing.promise;
    void call(page.document().onSave, (record: unknown) => record);
    scope.resolve(); await settled();
    const alive = page.net.saves[0]?.isCurrent();
    writing.resolve(); await settled();
    assert.equal(alive, true);
});
test('la risposta della creazione non ferma il salvataggio avviato dopo', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    page.pick('Scheda di destinazione', A.id); await settled();
    const start = () => find(page.draw(), node => typeof node.type === 'function' && node.type.name === 'NewPatientFromDocument').props;
    call(start().onStart, 's');
    const create = start();
    const writing = Promise.withResolvers<void>(); page.net.writing = writing.promise;
    call(saveOf(page));
    assert.equal(page.net.saves.length, 1);
    page.net.patients = [A, B, C];
    await call(create.onCreated, C.id);
    const alive = page.net.saves[0]?.isCurrent();
    writing.resolve(); await settled();
    assert.equal(alive, true);
});

for (const options of [{ missing: true }, { broken: true }]) {
    test(`se il dossier è ${'missing' in options ? 'assente' : 'illeggibile'} la selezione resta disponibile`, async () => {
        const page = await workspace(A.id, { ...options, staged: true });
        assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [0, 0, undefined]);
    });
}

test('la creazione confermata collega la nuova scheda se la destinazione non è cambiata', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const start = () => find(page.draw(), node => typeof node.type === 'function' && node.type.name === 'NewPatientFromDocument').props;
    call(start().onStart, 's');
    page.net.patients = [A, B, C];
    await call(start().onCreated, C.id);
    assert.equal(find(page.draw(), node => node.props.label === 'Scheda di destinazione').props.value, C.id);
    assert.equal(start().creating, 's');
    page.pick('Scheda di destinazione', B.id); await settled();
    assert.equal(start().creating, null);
    assert.equal(find(page.draw(), node => node.props.label === 'Scheda di destinazione').props.value, B.id);
});

for (const staged of [false, true]) {
    test(`la scheda archiviata aperta dal suo indirizzo resta leggibile${staged ? ' con una selezione preparata' : ''}`, async () => {
        const page = await workspace(A.id, { patients: [B], archived: A, staged });
        assert.equal(page.person(), A);
        assert.equal(page.net.settled, Number(staged));
        const picker = (label: string) => {
            const patients = find(page.draw(), node => node.props.label === label).props.patients;
            assert.ok(Array.isArray(patients));
            return [...patients];
        };
        assert.deepEqual(picker('Scheda'), [B, A]);
        if (staged) assert.deepEqual(picker('Scheda di destinazione'), [B]);
        page.pick('Scheda', B.id); await settled();
        assert.equal(page.person(), B);
        assert.deepEqual(picker('Scheda'), [B]);
    });
}

test('la scheda iniziale eliminata durante la revisione si chiude', async () => {
    const page = await workspace(A.id);
    assert.equal(page.person(), A);
    page.net.patients = [B];
    await page.refresh(); await settled();
    assert.equal(page.person(), undefined);
});

test('la scheda creata dopo un’altra azione compare fra le destinazioni', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const form = () => find(page.draw(), node => typeof node.type === 'function' && node.type.name === 'NewPatientFromDocument').props;
    call(form().onStart, 's');
    page.pick('Scheda', A.id); await settled();
    page.net.patients = [A, B, C];
    await call(form().onCreated, C.id); await settled();
    const picker = find(page.draw(), node => node.props.label === 'Scheda di destinazione').props;
    assert.equal(page.person(), A);
    assert.equal(picker.value, '');
    assert.ok(Array.isArray(picker.patients));
    assert.deepEqual([...picker.patients], [A, B, C]);
});

for (const label of ['Scheda di destinazione', 'Scheda']) test(`${label}: il cambio chiude la ricevuta ma conserva una creazione ancora in corso`, async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const form = () => find(page.draw(), node => typeof node.type === 'function' && node.type.name === 'NewPatientFromDocument').props;
    const notices = () => flatten(page.draw()).filter(node => node.props.role === 'alert').map(node => text(node)).join(' ');
    call(form().onStart, 's');
    page.pick(label, B.id); await settled();
    assert.equal(form().creating, 's');
    page.net.patients = [A, B, C];
    await call(form().onCreated, C.id);
    const picker = () => find(page.draw(), node => node.props.label === 'Scheda di destinazione').props;
    assert.equal(picker().value, label === 'Scheda' ? '' : B.id);
    assert.deepEqual(picker().patients, [A, B, C]);
    assert.equal(form().creating, 's');
    assert.doesNotMatch(notices(), /Scheda creata dal documento/u);
    page.pick(label, A.id); await settled();
    assert.equal(form().creating, null);
    call(form().onStart, 's');
    await call(form().onCreated, C.id);
    assert.equal(form().creating, 's');
    assert.match(notices(), /Scheda creata dal documento/u);
    page.pick(label, B.id); await settled();
    assert.equal(form().creating, null);
    assert.doesNotMatch(notices(), /Scheda creata dal documento/u);
});

function creationForm(page: Workspace, index = 0) {
    const node = flatten(page.draw()).filter(node => typeof node.type === 'function' && node.type.name === 'NewPatientFromDocument')[index];
    assert.ok(node);
    return node;
}

test('la destinazione discordante lascia montato il modulo, ne ferma i comandi e non riceve il documento', async () => {
    const page = await workspace(null, { coded: true, patients: [{ ...B, taxCode: syntheticTaxCode(902) }] });
    page.files(); await settled();
    const view = () => {
        const node = creationForm(page);
        return flatten(call(node.type, node.props)).find(child => typeof child.type === 'function' && child.type.name === 'ReviewDossierSource');
    };
    call(creationForm(page).props.onStart, 's');
    assert.ok(view());
    page.pick('Scheda di destinazione', B.id); await settled();
    assert.equal(creationForm(page).props.identityBlocking, true);
    assert.ok(view());
    assert.equal(view()?.props.blocked, true);
    page.net.patients = [A, B, { ...C, taxCode: syntheticTaxCode(903) }];
    await call(creationForm(page).props.onCreated, C.id);
    assert.ok(view());
    assert.equal(find(page.draw(), node => node.props.label === 'Scheda di destinazione').props.value, B.id);
    page.pick('Scheda di destinazione', A.id); await settled();
    assert.equal(creationForm(page).props.creating, null);
    assert.equal(view(), undefined);
});

test('la seconda creazione aspetta la conclusione della prima', async () => {
    const page = await workspace(null, { second: true });
    page.files(); await settled();
    call(creationForm(page).props.onStart, 's');
    assert.equal(creationForm(page, 1).props.busy, true);
    await call(creationForm(page).props.onCreated, C.id);
    assert.equal(creationForm(page, 1).props.busy, false);
});

test('una ricevuta vecchia non conclude la nuova creazione dalla stessa fonte', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    call(creationForm(page).props.onStart, 's');
    const old = creationForm(page).props.onCreated;
    call(creationForm(page).props.onCancel);
    call(creationForm(page).props.onStart, 's');
    await call(old, C.id);
    page.pick('Scheda di destinazione', B.id); await settled();
    assert.equal(creationForm(page).props.creating, 's');
});

function startPrepared(page: Workspace) {
    const file = Promise.withResolvers<string>();
    const input = find(page.draw(), node => node.props['data-testid'] === 'dossier-prepared');
    call(input.props.onChange, { currentTarget: { files: [{ size: 256, text: () => file.promise }], value: '' } });
    return file;
}

const extraction = (day: string) => JSON.stringify({
    schema: 'mediflow.dossier_prepared_extraction.v1', preparedAt: day, sources: [{ sha256: 'a'.repeat(64) }],
});
const preparedStatus = (page: Workspace) => flatten(page.draw()).filter(node => node.props['data-testid'] === 'dossier-prepared-status').map(node => text(node)).join(' ');
const preparedNotice = (page: Workspace) => flatten(page.draw()).filter(node => node.props.role === 'alert').map(node => text(node)).join(' ');

test('la lettura dell’estrazione terminata dopo il cambio di scheda non riapre la vecchia selezione', async () => {
    const page = await workspace(A.id, { staged: true });
    const first = startPrepared(page);
    page.pick('Scheda', B.id);
    await settled();
    assert.equal(page.person(), B);
    first.resolve(extraction('2000-01-01'));
    await settled();
    assert.equal(page.person(), B);
    assert.equal(page.net.inventories, 1);
    assert.equal(preparedStatus(page), '');
    assert.equal(page.net.saves.length, 0);
});

test('la lettura precedente non sostituisce la selezione più recente e non lascia avvisi', async () => {
    const page = await ready();
    const previous = startPrepared(page);
    const failed = startPrepared(page);
    startPrepared(page).resolve(extraction('2000-01-02'));
    await settled();
    assert.match(preparedStatus(page), /2000-01-02/u);
    previous.resolve(extraction('2000-01-01'));
    failed.reject(new Error('lettura precedente'));
    await settled();
    assert.match(preparedStatus(page), /2000-01-02/u);
    assert.equal(page.net.inventories, 2);
    assert.equal(preparedNotice(page), '');
});

test('rimuovere l’estrazione annulla anche la sostituzione in corso senza altri file', async () => {
    const page = await workspace(null);
    startPrepared(page).resolve(extraction('2000-01-01'));
    await settled();
    const replacement = startPrepared(page);
    call(find(page.draw(), node => node.type === 'button' && text(node).includes('Rimuovi estrazione')).props.onClick);
    replacement.resolve(extraction('2000-01-02'));
    await settled();
    assert.equal(preparedStatus(page), '');
    assert.equal(page.net.inventories, 0);
});

test('un errore di lettura corrente resta visibile', async () => {
    const page = await workspace(null);
    startPrepared(page).reject(new Error('non leggibile'));
    await settled();
    assert.match(preparedNotice(page), /Estrazione preparata non leggibile/u);
    assert.equal(preparedStatus(page), '');
});

const batchResult = (page: Workspace) => find(page.draw(), node => node.type === 'batch').props.onCreated;
const destination = (page: Workspace) => find(page.draw(), node => node.props.label === 'Scheda di destinazione').props.value;
const confirmSources = (page: Workspace) => call(find(actions(page), node => node.type === 'input').props.onChange, { currentTarget: { checked: true } });

for (const timing of ['prima della lettura', 'durante la lettura', 'dopo altri file']) {
    test(`la risposta del lotto rispetta la destinazione scelta ${timing}`, async () => {
        const page = await workspace(null);
        page.files(); await settled();
        const choose = async () => {
            page.pick('Scheda di destinazione', B.id); await settled();
            confirmSources(page);
        };
        if (timing === 'prima della lettura') await choose();
        const complete = batchResult(page);
        if (timing === 'dopo altri file') { page.files(); await settled(); }
        if (timing !== 'prima della lettura') await choose();
        page.net.patients = [A, B, C];
        await call(complete, { g: C.id }); await settled();
        assert.equal(destination(page), B.id);
        call(saveOf(page)); await settled();
        assert.deepEqual(page.net.saves.map(({ patientId, confirmed }) => [patientId, confirmed]), [[B.id, true]]);
    });
}

for (const changed of [true, false]) test(`il lotto può proporre la destinazione soltanto per gli stessi file, cambio: ${changed}`, async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const complete = batchResult(page);
    if (changed) { page.files(); await settled(); }
    page.net.patients = [A, B, C];
    await call(complete, { g: C.id }); await settled();
    assert.equal(destination(page), changed ? '' : C.id);
    if (changed) { page.pick('Scheda di destinazione', B.id); await settled(); }
    assert.equal(find(actions(page), node => node.type === 'input').props.checked, false);
    assert.equal(find(actions(page), node => node.type === 'button').props.disabled, true);
});

test('la scomparsa della scheda in revisione non interrompe il salvataggio su un’altra persona', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    page.pick('Scheda di destinazione', B.id); await settled();
    page.pick('Scheda', A.id); await settled();
    confirmSources(page);
    const writing = Promise.withResolvers<void>();
    page.net.writing = writing.promise;
    call(saveOf(page)); await settled();
    page.net.patients = [B];
    await page.refresh(); await settled();
    assert.equal(page.net.saves[0]?.isCurrent(), true);
    assert.notEqual(page.person(), A);
    writing.resolve(); await settled();
    assert.equal(page.person(), B);
    assert.equal(alerts(page), '');
});

test('la rilettura fallita lascia visibile il ritiro da verificare', async () => {
    const page = await ready();
    const reading = Promise.withResolvers<void>();
    page.net.reading = reading.promise;
    page.net.withdrawing = Promise.resolve(null);
    call(page.document().onWithdraw); await settled();
    reading.reject(new Error('lettura')); await settled();
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    assert.match(alerts(page), /Dossier non leggibile/u);
    assert.equal(page.net.withdrawals.length, 1);
});

test('la rilettura fallita dopo una scrittura conserva la revisione, l’esito e il modo di riprovare', async () => {
    const options: Options = {};
    const page = await workspace(A.id, options);
    options.broken = true;
    await call(page.document().onApply); await settled();
    assert.match(alerts(page), /Dossier non leggibile/u);
    assert.equal(page.person(), A);
    assert.ok(page.document().result);
    options.broken = false;
    call(page.document().onReload); await settled();
    assert.equal(alerts(page), '');
    assert.equal(page.net.saves.length, 1);
});

function report(page: Workspace) {
    return flatten(page.draw()).find(node => node.props['data-testid'] === 'dossier-bulk-result');
}

async function applyBatch(page: Workspace) {
    call(find(page.opened().tree, node => node.props['data-testid'] === 'dossier-bulk').props.onClick);
    await settled();
    assert.equal(page.net.saves.length, 1);
    const docs = page.net.saves[0]?.selection;
    assert.equal(docs?.length, 1);
    assert.equal(docs[0]?.attachment.id, 'doc-a');
    assert.equal(docs[0]?.attachment.currentness.revision, 1);
}

for (const [step, expected] of [
    ['decisions', 'Verifica se le scelte sono state salvate'],
    ['writes', 'Controlla le voci in scheda'],
    ['completion', 'Verifica se la revisione del documento è stata chiusa'],
    ['reread', 'Non è stato possibile rileggere la scheda'],
] as const) test(`il resoconto del lotto resta visibile se non si ricarica la scheda (${step})`, async () => {
    const options: Options = { bulk: { step, ...(step === 'reread' ? {} : { attachmentId: 'doc-a' }) } };
    const page = await workspace(A.id, options);
    if (step === 'writes') options.missing = true;
    else options.broken = true;
    await applyBatch(page);
    assert.equal(page.person(), step === 'writes' ? undefined : A);
    const result = report(page);
    assert.ok(result);
    assert.ok(text(result).includes(expected));
    assert.equal(text(result).includes('passaggio saltato'), false);
    if (step !== 'reread') {
        assert.ok(flatten(result).some(node => node.type === 'privacy-blur' && text(node) === 'referto.pdf'));
        assert.equal(text(result).includes('doc-a'), false);
    }
    options.missing = options.broken = false;
    page.pick('Scheda', B.id); await settled();
    assert.equal(page.person(), B);
    assert.equal(report(page), undefined);
});

test('il resoconto distingue i passaggi saltati dalle scritture confermate e si cancella con altri file', async () => {
    const page = await workspace(A.id, { bulk: null });
    await applyBatch(page);
    assert.equal(page.person(), A);
    const result = report(page);
    assert.ok(result);
    assert.match(text(result), /1 passaggio saltato/u);
    assert.match(text(result), /1 scrittura confermata/u);
    assert.doesNotMatch(text(result), /Verifica se|Controlla le voci|Non è stato possibile/u);
    page.files(); await settled();
    assert.equal(report(page), undefined);
});

for (const start of ['applica', 'ricarica'] as const) test(`dopo l’errore di lettura su A la vista non passa alla scheda B non leggibile (${start})`, async () => {
    const options: Options = {};
    const page = await workspace(A.id, options);
    options.broken = true;
    const first = page.document();
    if (start === 'applica') await call(first.onApply);
    else await call(first.onReload);
    await settled();
    assert.equal(page.person(), A);
    assert.match(alerts(page), /Dossier non leggibile/u);
    const retry = find(page.draw(), node => node.type === 'button' && text(node) === 'Rileggi dossier');
    assert.equal(page.document().busy, true);
    await call(first.onApply);
    assert.equal(page.net.saves.length, Number(start === 'applica'));
    page.pick('Scheda', B.id);
    await settled();
    assert.equal(page.person(), undefined);
    assert.match(alerts(page), /Dossier non leggibile/u);
    await call(first.onApply);
    await settled();
    assert.equal(page.net.saves.length, Number(start === 'applica'));
    options.broken = false;
    await call(retry.props.onClick); await settled();
    assert.equal(page.person(), undefined);
    page.pick('Scheda', A.id);
    await settled();
    assert.equal(page.person(), A);
    assert.equal(alerts(page), '');
    await call(first.onApply); await settled();
    assert.equal(page.net.saves.length, Number(start === 'applica'));
});

test('Rileggi dossier non ripete la scrittura dopo un errore temporaneo', async () => {
    const options: Options = {};
    const page = await workspace(A.id, options);
    options.broken = true;
    await call(page.document().onApply); await settled();
    assert.ok(page.document().result);
    const retry = () => flatten(page.draw()).find(node => node.type === 'button' && text(node) === 'Rileggi dossier');
    assert.equal(page.document().busy, true);
    await call(page.document().onApply); await settled();
    assert.equal(page.net.saves.length, 1);
    await call(retry()?.props.onClick); await settled();
    assert.match(alerts(page), /Dossier non leggibile/u);
    options.broken = false;
    await call(retry()?.props.onClick); await settled();
    assert.equal(page.document().busy, false);
    assert.equal(retry(), undefined);
    assert.equal(alerts(page), '');
    assert.equal(page.net.saves.length, 1);
    assert.equal(page.person(), A);
});

const reread = async (page: Workspace) => {
    await call(find(page.draw(), node => node.type === 'button' && text(node) === 'Rileggi dossier').props.onClick);
    await settled();
};

test('Rileggi dossier conserva il resoconto da verificare se una cartella è ancora in attesa', async () => {
    const options: Options = { staged: true, unlisted: true, bulk: { step: 'writes', attachmentId: 'doc-a' } };
    const page = await workspace(A.id, options);
    assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [1, 0, A]);
    options.unlisted = false;
    options.broken = true;
    await applyBatch(page);
    options.broken = false;
    await reread(page);
    assert.match(text(report(page)), /Controlla le voci in scheda/u);
    assert.deepEqual([page.net.inventories, page.net.saves.length, page.person()], [1, 1, A]);
});

test('Rileggi dossier conserva gli altri file scelti dopo la prima lettura non riuscita', async () => {
    const options: Options = { staged: true, broken: true };
    const page = await workspace(A.id, options);
    page.files(); await settled();
    page.pick('Scheda', A.id); await settled();
    options.broken = false;
    await reread(page);
    assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [1, 0, A]);
});

test('Rileggi dossier apre la cartella in attesa se la prima lettura non era riuscita', async () => {
    const options: Options = { staged: true, broken: true };
    const page = await workspace(A.id, options);
    options.broken = false;
    await reread(page);
    assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [1, 1, A]);
});

test('Rileggi dossier conserva l’avviso di ritiro incerto con una cartella in attesa', async () => {
    const options: Options = { staged: true, unlisted: true };
    const page = await workspace(A.id, options);
    assert.deepEqual([page.net.inventories, page.net.settled, page.person()], [1, 0, A]);
    options.unlisted = false;
    options.broken = true;
    page.net.withdrawing = Promise.resolve(null);
    call(page.document().onWithdraw); await settled();
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    options.broken = false;
    await reread(page);
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    assert.doesNotMatch(alerts(page), /Dossier non leggibile/u);
    assert.deepEqual([page.net.inventories, page.net.withdrawals.length, page.person()], [1, 1, A]);
});

test('tornando su una scheda con cartella in attesa, una nuova lettura conserva il ritiro incerto anche senza altri file', async () => {
    const options: Options = { staged: true, broken: true };
    const page = await workspace(A.id, options);
    options.broken = false;
    page.pick('Scheda', B.id); await settled();
    assert.equal(page.person(), B);
    page.pick('Scheda', A.id); await settled();
    assert.deepEqual([page.person(), page.net.inventories], [A, 0]);
    const prior = page.document();
    options.broken = true;
    page.net.withdrawing = Promise.resolve(null);
    call(prior.onWithdraw); await settled();
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    options.broken = false;
    await reread(page);
    assert.match(alerts(page), /Esito del ritiro da verificare/u);
    await call(prior.onApply); await settled();
    assert.deepEqual([page.net.inventories, page.net.settled, page.net.withdrawals.length, page.net.saves.length, page.person()], [0, 0, 1, 0, A]);
});

test('la scelta di escludere una fonte è riservata ai file ammessi e ancora da importare', async () => {
    const page = await workspace(null, { exclusions: true });
    page.files(); await settled();
    page.pick('Scheda di destinazione', A.id); await settled();
    const rows = flatten(page.draw()).filter(node => node.props['data-testid'] === 'dossier-source');
    assert.deepEqual(rows.map(row => row.props['data-source-status']), ['ready', 'already_imported', 'ready']);
    assert.deepEqual(rows.map(row => text(row).includes('Escludi questa fonte')), [true, false, false]);
    assert.equal(page.net.saves.length, 0);
});

for (const removed of [false, true]) test(`la prima lettura riuscita della cartella rispetta l’estrazione ${removed ? 'rimossa' : 'scelta'} prima di riprovare`, async () => {
    const options: Options = { staged: true, broken: true };
    const page = await workspace(A.id, options);
    startPrepared(page).resolve(extraction('2000-01-02')); await settled();
    assert.match(preparedStatus(page), /2000-01-02/u);
    if (removed) {
        await call(find(page.draw(), node => node.type === 'button' && text(node) === 'Rimuovi estrazione').props.onClick);
        await settled();
        assert.equal(preparedStatus(page), '');
    }
    await reread(page);
    assert.deepEqual(page.net.preparations, []);
    options.broken = false;
    await reread(page);
    assert.deepEqual(page.net.preparations, [removed ? null : '2000-01-02']);
    assert.deepEqual([page.net.settled, page.net.saves.length, page.person()], [1, 0, A]);
});

test('un cambio forzato del JSON durante la lettura iniziale non lascia occupato il dossier', async () => {
    const reading = Promise.withResolvers<void>();
    const page = await workspace(A.id, { reading: reading.promise });
    const input = () => find(page.draw(), node => node.props['data-testid'] === 'dossier-prepared');
    const before = input().props.disabled;
    startPrepared(page).resolve(extraction('2000-01-03')); await settled();
    reading.resolve(); await settled();
    assert.equal(page.person(), A);
    assert.deepEqual([before, input().props.disabled], [true, false]);
    assert.equal(preparedStatus(page), '');
    assert.equal(page.net.saves.length, 0);
});

test('la rilettura della cartella attende che il JSON scelto sia disponibile', async () => {
    const options: Options = { staged: true, broken: true };
    const page = await workspace(A.id, options);
    const retry = () => find(page.draw(), node => node.type === 'button' && text(node) === 'Rileggi dossier');
    const first = startPrepared(page);
    assert.equal(retry().props.disabled, true);
    first.resolve('null'); await settled();
    assert.equal(retry().props.disabled, false);
    assert.equal(preparedStatus(page), '');
    const next = startPrepared(page);
    assert.equal(retry().props.disabled, true);
    next.resolve(extraction('2000-01-04')); await settled();
    assert.equal(retry().props.disabled, false);
    options.broken = false;
    await reread(page);
    assert.deepEqual(page.net.preparations, ['2000-01-04']);
    assert.deepEqual([page.net.saves.length, page.person()], [0, A]);
});

for (const stage of ['in corso', 'concluso'] as const) {
    for (const valid of [false, true]) test(`un JSON tardivo non cambia il lotto ${stage}, estrazione valida: ${valid}`, async () => {
        const page = await workspace(null);
        page.files(); await settled();
        const batch = () => find(page.draw(), node => node.type === 'batch');
        const original = [...page.net.preparations];
        const pending = startPrepared(page);
        call(batch().props.onBusy, 'Preparazione della conferma…');
        assert.equal(batch().props.busy, true);
        if (stage === 'concluso') call(batch().props.onBusy, null);
        pending.resolve(valid ? extraction('2000-01-03') : 'null'); await settled();
        assert.equal(batch().props.busy, stage === 'in corso');
        assert.equal(preparedNotice(page), '');
        assert.equal(preparedStatus(page), '');
        assert.deepEqual(page.net.preparations, original);
        if (stage === 'in corso') call(batch().props.onBusy, null);
        assert.equal(batch().props.busy, false);
        assert.deepEqual(page.net.saves, []);
    });
}

test('un lotto sostituito non annulla la lettura dei nuovi file', async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const batch = () => find(page.draw(), node => node.type === 'batch');
    const replaced = batch().props.onBusy;
    call(replaced, 'Creazione schede: 1 di 2…');
    page.files();
    call(replaced, 'Creazione schede: 2 di 2…');
    call(replaced, null);
    assert.equal(batch().props.busy, true);
    await settled();
    assert.equal(batch().props.busy, false);
    assert.ok(find(page.draw(), node => node.props['data-testid'] === 'dossier-group'));
});

for (const stage of ['in corso', 'concluso'] as const) test(`la conferma del lotto lascia visibili gli originali già presenti, lotto ${stage}`, async () => {
    const page = await workspace(null);
    page.files(); await settled();
    const learning = Promise.withResolvers<Set<string>>();
    page.net.learning = learning.promise;
    page.pick('Scheda di destinazione', A.id);
    const batch = () => find(page.draw(), node => node.type === 'batch');
    call(batch().props.onBusy, 'Preparazione della conferma…');
    if (stage === 'concluso') call(batch().props.onBusy, null);
    learning.resolve(new Set(['sha'])); await settled();
    assert.equal(batch().props.busy, stage === 'in corso');
    assert.ok(find(page.draw(), node => node.props['data-testid'] === 'dossier-known'));
    assert.deepEqual(page.net.saves, []);
});
