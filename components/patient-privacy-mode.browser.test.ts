import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test, { after, before } from 'node:test';
import { chromium, expect, type Browser, type Page } from '@playwright/test';
import { build } from 'esbuild';
import { secureLaunch } from '../e2e/fixtures/secure-browser';

const ORIGIN = 'http://127.0.0.1:48981';
const BLUR_RULE = /\.liquid-blur \{[^}]+\}/u.exec(readFileSync('app/globals.css', 'utf8'))![0];

const fixture = `import React from 'react';import {createRoot} from 'react-dom/client';
import {db} from './lib/db';
import {ConfirmProvider} from './components/ui/confirm-dialog';
import {ToastProvider} from './components/ui/toast-provider';
import {PrivacyProvider} from './components/privacy-provider';
import {RuntimeTwinDesignProvider} from './components/runtime-twin-design';
import ObservationManager from './components/observation-manager';
import TherapyManager from './components/therapy-manager';
import ServicePrescriptionManager from './components/service-prescription-manager';
import ProstheticPrescriptionManager from './components/prosthetic-prescription-manager';
import DocumentInsightsPanel from './components/document-insights-panel';
import DocumentUpload from './components/document-upload';
import ServicePackageProposals from './components/service-package-proposals';
import {DocumentReferenceChip} from './components/document-reference-chip';
import {ProstheticsOriginalLinks} from './components/prosthetics-source-documents';
import {PatientSheetActivity} from './components/patient-sheet-activity';
import SissPatientContextPanel from './components/siss-patient-context-panel';
import SissHandoffDiary from './components/siss-handoff-diary';
import {VisitCoverage} from './components/visit-coverage';
import {ReportWaitChoice} from './components/report-wait-choice';
import {projectPatientSummary} from './lib/patient-summary';
import {projectVisitReference} from './lib/patient-therapy-changes';
import {TurnoArea} from './components/kree8/areas/turno-area';
import {IncaricoArea} from './components/kree8/areas/incarico-area';
import {LiveHandoffArea} from './components/kree8/areas/live-handoff-area';
import {mapPatientsForKree8} from './components/kree8/cockpit-shared';
import {DossierFolderReview,FactField} from './components/dossier-import-panel';
import Timeline from './components/timeline';
const id='paziente-sintetico', at=new Date('2026-11-01T09:00:00Z'), later=new Date('2026-11-20T09:00:00Z'), noop=()=>{};
const base={patientId:id,version:1,createdAt:at,source:'manual'};
const measure={...base,createdAt:later,codeSystem:'LOINC',code:'ZQ-1',display:'zqmisura',unitSystem:'UCUM',unitCode:'zqunita',refLow:'611',refHigh:'641',notes:'zqnota misura'};
const measures=[{...measure,id:'o1',value:620,observedAt:at},{...measure,id:'o2',value:777,observedAt:later}];
const therapy={...base,id:'t1',drugName:'zqfarmaco',activePrinciple:'zqprincipio',dosage:'zqdose',motivation:'zqmotivo',diagnosisCode:'ZQ00',diagnosisName:'zqdiagnosi',status:'active',startDate:at};
const diagnosis={id:'d1',code:'ZQ00',description:'zqdiagnosi',system:'ICD-11',date:at};
const patient={id,firstName:'zqnome',lastName:'zqcognome',taxCode:'CF_TEST_00000081',diagnoses:[diagnosis],allergies:[],exemptions:[],createdAt:at,updatedAt:later,isArchived:false,version:1};
const register=data=>({data,loading:false,error:null,refresh:noop});
const visit={...base,id:'e1',type:'visit',title:'zqvisita',content:'zqtesto',date:at,updatedAt:at,metadata:{source:'zqfonte'}};
const wait={id:'w1',prescriptionId:'rx',name:'zqesame',requestedAt:'2026-11-01'};
const scenes={
 parametri:()=><ObservationManager patientId={id} records={measures} observationsLoading={false} observationsError={null} refresh={noop} prefill={window.scenePrefill}/>,
 terapie:()=><TherapyManager patientId={id} patient={patient} register={{data:{records:[therapy],readAt:later},loading:false,error:null,refresh:noop}}/>,
 prestazioni:()=><ServicePrescriptionManager patientId={id} register={{...register([{...base,id:'s1',prescribedAt:at,status:'cancelled',category:'lab',serviceName:'zqprestazione',documentRefs:JSON.stringify(['zqreferto.pdf'])}]),items:[]}}/>,
 protesica:()=><ProstheticPrescriptionManager patientId={id} register={register([{...base,id:'p1',prescribedAt:at,status:'prescribed',category:'standard',description:'zqausilio'}])}/>,
 allegati:()=><><DocumentReferenceChip references={['zqreferto.pdf']}/><ProstheticsOriginalLinks documents={[{id:'x',name:'zqcatalogo.pdf',size:10,sha256:'0'}]}/></>,
 sintesi:()=><DocumentInsightsPanel patient={{...patient,documentInsights:[{id:'i1',date:at,fileName:'zqdimissione.pdf',rawMarkdown:'zqsorgente',summary:'zqsintesi',quality:{reason:'zqqualita'},extractedData:{diagnoses:[{code:'ZQ00',description:'zqestratta',system:'ICD-11'}],medications:['zqestratto']}}]}}/>,
 documenti:()=><DocumentUpload patientId={id}/>,
 pacchetti:()=><ServicePackageProposals patientId={id} territorialCapability={{schemaVersion:'mediflow.territorial-packs.v1',revision:1,preset:'core+it+lom',status:'ready'}} diagnoses={[{code:'5A11',description:'Diabete mellito tipo 2',system:'ICD-11',date:at}]} exemptionCodes={['013']} prescriptions={[]} items={[]} observations={[]} asOf="2026-11-28"/>,
 riepilogo:()=><PatientSheetActivity patientId={id} reference={projectVisitReference(id,[visit],later)} now={later} entries={[visit]} therapies={[]} measures={measures} summary={projectPatientSummary({patient,reference:projectVisitReference(id,[visit],later),readAt:later,entries:[visit],therapies:[],observations:measures,checkups:[],attachments:[],servicePrescriptions:[],servicePrescriptionItems:[],prostheticPrescriptions:[]})} unavailable={false} loading={false} openDiary={noop} openSource={noop}/>,
 diario:()=><Timeline entries={[visit,{...visit,id:'e2',title:'zqcancellata',deletedAt:later,deletionReason:'zqmotivazione'}]} patientDiary/>,
 siss:()=><SissPatientContextPanel patientId={id} patientTaxCode="CF_TEST_00000081" fseReadiness={{loading:false,error:null,validation:null}} onRefreshFseReadiness={noop}/>,
 sissDiario:()=><SissHandoffDiary patientId={id}/>,
 visite:()=><VisitCoverage patient={patient} sources={[{date:'2026-11-01',text:'zqtesto'}]}/>,
 attese:()=><ReportWaitChoice waits={[wait,{...wait,id:'w2',name:'zqaltro'}]} proposals={[{key:'k',possible:[wait],closes:[]}]} names={{k:'zqreferto.pdf'}} choices={{}} onChoose={noop} disabled={false}>{()=>null}</ReportWaitChoice>,
 oggi:()=><TurnoArea patientState={{status:'ready',patients:[]}} agendaState={{status:'ready',rows:[{id:'c1',patientId:id,title:'zqcontrollo',sub:'zqnome zqcognome',dateLabel:'Oggi',time:'09:00',filterCategory:'today',patientHref:'/patients/x',pill:'neutral',pillLabel:'Previsto'}]}} diaryState={{status:'ready',entries:[{id:'e1',title:'zqvisita',patientName:'zqnome',patientHref:'/patients/x',dateLabel:'Oggi',typeLabel:'Visita'}]}} onRetry={noop} onRetryDiary={noop}/>,
 pazienti:()=><IncaricoArea patients={mapPatientsForKree8([patient])} patientStatus="ready" todos={{status:'ready',byPatient:new Map([[id,{next:{title:'zqcontrollo',date:at},count:1}]])}} selectedPatientId={id} searchFocusSignal={0} onSelectPatient={noop} onAlignPatient={noop} onOpenArea={noop}/>,
 passaggio:()=><LiveHandoffArea patient={mapPatientsForKree8([patient])[0]}/>,
 campoDocumento:()=><FactField spec={{name:'description',label:'Descrizione'}} value="zqdiagnosi" disabled={false} id="campo" onChange={noop}/>,
 cartella:()=><DossierFolderReview initialPatientId={id}/>,
};
const Scene=scenes[new URLSearchParams(location.search).get('scena')];
crypto.subtle.generateKey({name:'AES-GCM',length:256},false,['encrypt','decrypt']).then(key=>{db.setKey(key);
createRoot(document.getElementById('root')).render(<RuntimeTwinDesignProvider><PrivacyProvider><ToastProvider><ConfirmProvider><Scene/></ConfirmProvider></ToastProvider></PrivacyProvider></RuntimeTwinDesignProvider>);});`;

let browser: Browser;
let script = '';
let styles = '';
before(async () => {
    const bundle = await build({
        stdin: { contents: fixture, resolveDir: process.cwd(), loader: 'tsx' },
        bundle: true, write: false, outfile: 'fixture/bundle.js', platform: 'browser', format: 'iife', jsx: 'automatic',
        define: { 'import.meta.url': JSON.stringify(ORIGIN), 'process.env': '{}', 'process.env.NODE_ENV': '"production"' },
        plugins: [{ name: 'fixture', setup(b) {
            b.onLoad({ filter: /effects\/use-visit-coverage\.ts$/ }, () => ({ contents: `const reference={sourceId:'e1',start:0,title:'zqvisita',date:'2026-11-01',quote:'zqcitazione'};
                export const useVisitCoverage=()=>({mentions:[{...reference,references:[reference],kind:'therapy',label:'zqfarmaco',dosage:'zqdose',reason:'different',therapyId:'t1',suspended:false,subject:'patient'}],register:{},checks:{},failed:false});` }));
            b.onLoad({ filter: /components\/security-provider\.tsx$/ }, () => ({ contents: `const user={id:'medico',displayName:'Medico',role:'admin'};
                export const useSecurity=()=>({isAuthenticated:true,isLocked:false,user,authRecoveryState:'ready',recoveryBackup:async()=>null,unlockCredential:'pin'});` }));
            b.onLoad({ filter: /security\/client-auth-api\.ts$/ }, ({ path }) => ({ loader: 'ts', contents: readFileSync(path, 'utf8')
                .replace('let documentGeneration: string | null = null', `let documentGeneration: string | null = '00000000-0000-4000-8000-000000000001'`) }));
            b.onResolve({ filter: /^next\/navigation$/ }, () => ({ path: 'navigation', namespace: 'fixture' }));
            b.onLoad({ filter: /.*/, namespace: 'fixture' }, () => ({ contents: 'export const usePathname=()=>"/";export const useParams=()=>({});export const useRouter=()=>({push(){},replace(){},back(){},refresh(){},prefetch(){}});export const useSearchParams=()=>new URLSearchParams();' }));
        } }],
    });
    script = bundle.outputFiles.find(file => file.path.endsWith('.js'))!.text;
    styles = bundle.outputFiles.find(file => file.path.endsWith('.css'))!.text;
    browser = await chromium.launch(secureLaunch({ headless: true }));
});
after(async () => { await browser?.close(); });

type Scene = {
    name: string; scena: string; shown: RegExp; secret?: RegExp; editable?: true;
    prefill?: object; act?: (page: Page) => Promise<void>;
};

const menuItem = async (page: Page, trigger: RegExp, item: string) => {
    await page.getByRole('button', { name: trigger }).first().click();
    await page.getByRole('menuitem', { name: item }).click();
};

const SCENES: Scene[] = [
    { name: 'pacchetti di prestazioni', scena: 'pacchetti', shown: /nefropatia/iu, secret: /diabet|nefropat|retinopat|cardiopat|90\.\d|malattia renale/iu, editable: true },
    { name: 'documenti collegati e originali di catalogo', scena: 'allegati', shown: /zqreferto[\s\S]*zqcatalogo/u },
    { name: 'prestazioni', scena: 'prestazioni', shown: /zqreferto/u, act: async page => {
        await page.getByText(/documenti/iu).first().click();
    } },
    { name: 'conferma di eliminazione di una misura', scena: 'parametri', shown: /Eliminare la misura «zqmisura»\?/u, act: page => menuItem(page, /^Azioni misura/u, 'Elimina misura') },
    { name: 'conferma di eliminazione di una terapia', scena: 'terapie', shown: /Eliminare la terapia «zqfarmaco»\?/u, act: page => menuItem(page, /^Altre azioni/u, 'Elimina (inserita per errore)') },
    { name: 'cambio di stato di una terapia', scena: 'terapie', shown: /Sospendere zqfarmaco, zqdose\?/u, act: page => menuItem(page, /^Altre azioni/u, 'Sospendi') },
    { name: 'menu di una terapia', scena: 'terapie', shown: /zqprincipio[\s\S]*ZQ00/iu, act: page => page.getByRole('button', { name: /^Altre azioni/u }).click() },
    { name: 'conferma di eliminazione di una prestazione', scena: 'prestazioni', shown: /Eliminare la prestazione "zqprestazione"\?/u, act: page => menuItem(page, /^Azioni prestazione|^Altre azioni/u, 'Elimina') },
    { name: 'conferma di eliminazione di un ausilio', scena: 'protesica', shown: /Eliminare la voce protesica "zqausilio"\?/u, act: page => menuItem(page, /^Azioni voce protesica/u, 'Elimina') },
    { name: 'conferma di eliminazione di una voce del diario', scena: 'diario', shown: /Eliminare la voce clinica «zqvisita»\?/u, act: page => menuItem(page, /^Azioni voce/u, 'Elimina voce clinica con motivazione') },
    { name: 'conferma di rimozione di una sintesi', scena: 'sintesi', shown: /La sintesi di "zqdimissione\.pdf"/u, act: page => page.getByRole('button', { name: /^Rimuovi/u }).first().click() },
    { name: 'sintesi aperta', scena: 'sintesi', shown: /zqqualita[\s\S]*zqsintesi/u, act: page => page.getByText('zqdimissione.pdf').first().click({ force: true }) },
    { name: 'conferma di eliminazione di un documento', scena: 'documenti', shown: /Eliminare il documento «zqallegato\.pdf»\?/u, act: page => menuItem(page, /^Altro per/u, 'Elimina') },
    { name: 'misura collegata a una prestazione', scena: 'parametri', shown: /Collegata a:[\s\S]*zqcollegata/u, prefill: { servicePrescriptionItemId: 'i1', servicePrescriptionItem: { serviceName: 'zqcollegata', prescriptionDate: '2026-11-01T09:00:00Z' } } },
    { name: 'parametri per data', scena: 'parametri', shown: /777[\s\S]*611/u, secret: /zq|777|611/iu, act: page => page.getByRole('button', { name: 'Per data' }).click() },
    { name: 'storico dei parametri', scena: 'parametri', shown: /zqnota misura/u, secret: /zq|777|620|611/iu },
    { name: 'Riepilogo, intervallo di riferimento', scena: 'riepilogo', shown: /fino a 641/u, secret: /zq|611|641|777/iu, act: page => page.locator('details > summary').first().click() },
    { name: 'diario, fonte della voce', scena: 'diario', shown: /Fonte:[\s\S]*zqfonte/u },
    { name: 'diario, voce eliminata', scena: 'diario', shown: /zqmotivazione/u, act: page => page.getByRole('button', { name: /eliminate/iu }).first().click() },
    { name: 'pannello SISS', scena: 'siss', shown: /zqfarmaco[\s\S]*zqdiagnosi/u },
    { name: 'diario SISS', scena: 'sissDiario', shown: /zqmotivo/u, act: page => page.getByText('Dettagli del passaggio').click() },
    { name: 'dalle visite', scena: 'visite', shown: /zqcitazione/u, act: page => page.getByText(/^Dalle visite/u).click() },
    { name: 'attese di un referto', scena: 'attese', shown: /zqesame[\s\S]*zqaltro/u },
    { name: 'Oggi', scena: 'oggi', shown: /zqcontrollo[\s\S]*zqvisita/u },
    { name: 'Pazienti', scena: 'pazienti', shown: /zqcognome[\s\S]*zqdiagnosi/iu },
    { name: 'passaggio verso il SISS', scena: 'passaggio', shown: /zqcognome/iu },
    { name: 'Documenti, voce da rivedere', scena: 'campoDocumento', shown: /zqdiagnosi/u, editable: true },
    { name: 'Documenti, scheda di destinazione', scena: 'cartella', shown: /zqcognome/iu, editable: true },
];

async function open(scene: Scene, privacy: boolean) {
    const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
    page.setDefaultTimeout(4_000);
    await page.addInitScript(({ on, prefill }) => {
        localStorage.setItem('mediflow_privacy_mode', String(on));
        Object.assign(window, { scenePrefill: prefill });
    }, { on: privacy, prefill: scene.prefill });
    await page.route('**/*', async route => {
        const { pathname } = new URL(route.request().url());
        if (pathname === '/bundle.js') return route.fulfill({ contentType: 'text/javascript; charset=utf-8', body: script });
        if (!pathname.startsWith('/api/')) return route.fulfill({ contentType: 'text/html', body: `<!doctype html><html lang="it"><meta charset="utf-8"><style>${styles}${BLUR_RULE}.sr-only{position:absolute;width:1px;height:1px;overflow:hidden}.contents{display:contents}[hidden]{display:none!important}</style><div id="root"></div><script src="/bundle.js"></script></html>` });
        return route.fulfill({ json: API[pathname] ?? [] });
    });
    await page.goto(`${ORIGIN}/?scena=${scene.scena}`);
    await scene.act?.(page);
    return page;
}

const PATIENT = { id: 'paziente-sintetico', firstName: 'zqnome', lastName: 'zqcognome', taxCode: 'CF_TEST_00000081', version: 1, isArchived: false, createdAt: '2026-11-01T09:00:00.000Z', updatedAt: '2026-11-01T09:00:00.000Z' };
const row = { patientId: PATIENT.id, version: 1, createdAt: PATIENT.createdAt, updatedAt: PATIENT.createdAt };
const API: Record<string, unknown> = {
    '/api/patients': [PATIENT],
    [`/api/patients/${PATIENT.id}`]: { ...PATIENT, diagnoses: JSON.stringify([{ id: 'd1', code: 'ZQ00', description: 'zqdiagnosi', system: 'ICD-11' }]) },
    '/api/attachments': [{ ...row, id: 'a1', name: 'zqallegato.pdf', type: 'application/pdf', size: 10, path: 'x', currentness: { sourceRef: 'a'.repeat(64), revision: 1, freshnessEpoch: 1 } }],
    '/api/therapies': [{ ...row, id: 't1', drugName: 'zqfarmaco', dosage: 'zqdose', status: 'active' }],
    '/api/siss-handoffs': [{ ...row, id: 'h1', action: 'prescription.create', moduleLabel: 'Prescrizione', reason: 'zqmotivo', startedAt: PATIENT.createdAt, outcome: 'opened' }],
};

const readable = (page: Page) => page.evaluate(() => {
    const blurred = (element: Element | null): boolean => element !== null && (getComputedStyle(element).filter.includes('blur(') || blurred(element.parentElement));
    const rendered = (element: Element): boolean => getComputedStyle(element).display === 'contents' ? rendered(element.parentElement!) : element.checkVisibility();
    const shown = (element: Element) => rendered(element) && !blurred(element) && !element.closest('script, option');
    const attributes: string[] = [];
    const fields: string[] = [];
    for (const element of document.querySelectorAll('#root *')) {
        if (!element.closest('[inert]')) for (const name of ['aria-label', 'aria-description', 'title', 'alt', 'placeholder', 'data-tooltip']) attributes.push(element.getAttribute(name) ?? '');
        if (!shown(element)) continue;
        if (element instanceof HTMLInputElement || element instanceof HTMLTextAreaElement) fields.push(element.value);
        if (element instanceof HTMLSelectElement) fields.push(element.selectedOptions[0]?.textContent ?? '');
    }
    const text: string[] = [];
    const walker = document.createTreeWalker(document.getElementById('root')!, NodeFilter.SHOW_TEXT);
    while (walker.nextNode()) if (shown(walker.currentNode.parentElement!)) text.push(walker.currentNode.textContent ?? '');
    return { text, all: [...text, ...fields, ...attributes].filter(item => item.trim()) };
});

const EDITABLE = new Set(['textbox', 'searchbox', 'combobox']);

async function spoken(page: Page, editable: boolean) {
    const session = await page.context().newCDPSession(page);
    const { nodes } = await session.send('Accessibility.getFullAXTree');
    const byId = new Map(nodes.map(node => [node.nodeId, node]));
    const inField = (node: typeof nodes[number] | undefined): boolean => node !== undefined
        && (EDITABLE.has(String(node.role?.value)) || inField(byId.get(node.parentId ?? '')));
    return nodes.filter(node => !node.ignored && !(editable && inField(node)))
        .flatMap(node => [node.name?.value, node.value?.value, node.description?.value].map(value => String(value ?? '')).filter(Boolean));
}

for (const scene of SCENES) {
    test(`${scene.name}: in modalità riservata nulla resta leggibile`, { timeout: 30_000 }, async context => {
        const secret = scene.secret ?? /zq/iu;
        const plain = await open(scene, false);
        context.after(() => plain.close());
        await expect.poll(async () => { const { text, all } = await readable(plain); return [text.join(''), ...all].join('\n'); }, { timeout: 5_000 }).toMatch(scene.shown);
        const covered = await open(scene, true);
        context.after(() => covered.close());
        await expect(covered.locator('[data-privacy-masked]').first()).toBeAttached();
        const known = (await readable(plain)).all.length;
        await expect.poll(async () => (await readable(covered)).all.length, { timeout: 5_000 }).toBeGreaterThan(Math.min(known / 4, 3));
        assert.deepEqual((await readable(covered)).all.filter(text => secret.test(text)), []);
        assert.ok((await spoken(plain, false)).some(text => secret.test(text)));
        assert.deepEqual((await spoken(covered, scene.editable === true)).filter(text => secret.test(text)), []);
    });
}

test('a modalità spenta il titolo di una misura conserva carattere e colore', { timeout: 30_000 }, async context => {
    const page = await open({ name: 'parametri', scena: 'parametri', shown: /zq/u }, false);
    context.after(() => page.close());
    const title = page.getByRole('heading', { name: 'zqmisura' });
    const styleOf = (element: Element) => { const { fontSize, color } = getComputedStyle(element); return { fontSize, color }; };
    await page.addStyleTag({ content: ':root{--lume-ink:rgb(20,22,26);--lume-ink-muted:rgb(85,94,107)}' });
    assert.deepEqual(await title.locator('span').first().evaluate(styleOf), await title.evaluate(styleOf));
});
