import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import ts from 'typescript';
import type { Checkup, ClinicalEntry, Diagnosis, Observation, Patient, Therapy } from '@/lib/db';
import { projectPatientSummary } from '@/lib/patient-summary';
import { projectVisitReference } from '@/lib/patient-therapy-changes';

const privacyState = Object.assign(globalThis, { isPrivacyMode: false });

registerHooks({
    load: (url, context, next) => {
        if (url.endsWith('.module.css')) {
            return {
                format: 'commonjs',
                shortCircuit: true,
                source: 'const names = new Proxy({}, { get: (_t, key) => String(key) }); module.exports = { __esModule: true, default: names };',
            };
        }
        if (url.endsWith('/components/privacy-blur.tsx')) {
            const source = readFileSync(fileURLToPath(url), 'utf8');
            const out = ts.transpileModule(source, {
                fileName: fileURLToPath(url),
                compilerOptions: { jsx: ts.JsxEmit.ReactJSX, module: ts.ModuleKind.ES2022, target: ts.ScriptTarget.ES2022 },
            }).outputText;
            return { format: 'module', shortCircuit: true, source: out };
        }
        if (url.endsWith('/components/privacy-provider.tsx')) {
            return {
                format: 'module',
                shortCircuit: true,
                source: 'export const PrivacyProvider = ({ children }) => children; export const usePrivacy = () => ({ isPrivacyMode: globalThis.isPrivacyMode, togglePrivacyMode: () => {} }); export const usePrivacyOptional = () => ({ isPrivacyMode: globalThis.isPrivacyMode, togglePrivacyMode: () => {} });',
            };
        }
        return next(url, context);
    },
});

function stripMaskedSubtrees(html: string): string {
    const marker = 'data-privacy-masked="true"';
    let result = '';
    let cursor = 0;
    while (cursor < html.length) {
        const markerIndex = html.indexOf(marker, cursor);
        if (markerIndex === -1) {
            result += html.slice(cursor);
            break;
        }
        const openStart = html.lastIndexOf('<', markerIndex);
        result += html.slice(cursor, openStart);
        const tagMatch = /^<([a-zA-Z0-9-]+)/u.exec(html.slice(openStart));
        const tagName = tagMatch?.[1] ?? 'span';
        const openEnd = html.indexOf('>', markerIndex);
        if (openEnd === -1) break;
        assert.match(html.slice(openStart, openEnd), /class="[^"]*\bliquid-blur\b/u, 'dato segnato come nascosto ma senza sfocatura');
        if (html[openEnd - 1] === '/') {
            cursor = openEnd + 1;
            continue;
        }
        let depth = 1;
        let scan = openEnd + 1;
        const token = new RegExp(`<(\\/)?${tagName}(?=[\\s/>])`, 'gu');
        token.lastIndex = scan;
        let match: RegExpExecArray | null;
        while (depth > 0 && (match = token.exec(html)) !== null) {
            const closeBracket = html.indexOf('>', match.index);
            if (closeBracket === -1) break;
            const selfClosing = !match[1] && html[closeBracket - 1] === '/';
            if (!selfClosing) depth += match[1] ? -1 : 1;
            scan = closeBracket + 1;
            token.lastIndex = scan;
        }
        cursor = scan;
    }
    return result;
}

function visibleText(html: string): string {
    return html.replace(/<[^>]+>/gu, ' ').replace(/\s+/gu, ' ').trim();
}

function attributeValues(html: string): string[] {
    const values: string[] = [];
    const pattern = /\b(?:aria-label|aria-description|title|data-tooltip|value|alt|placeholder|href)="([^"]*)"/gu;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(html)) !== null) values.push(match[1]!);
    return values;
}

function unmaskedTableCells(html: string): string[] {
    const unmasked = stripMaskedSubtrees(html);
    const cells: string[] = [];
    const tdPattern = /<td\b[^>]*>([\s\S]*?)<\/td>/gu;
    let match: RegExpExecArray | null;
    while ((match = tdPattern.exec(unmasked)) !== null) {
        if (/<svg\b/u.test(match[1]!)) cells.push('[svg]');
        const cleaned = match[1]!
            .replace(/<time\b[^>]*>[\s\S]*?<\/time>/gu, '')
            .replace(/<button\b[^>]*>[\s\S]*?<\/button>/gu, '')
            .replace(/<a\b[^>]*>[\s\S]*?<\/a>/gu, '');
        const text = visibleText(cleaned);
        if (text) cells.push(text);
    }
    return cells;
}

const patientId = 'paziente-sintetico-riservata';
const readAt = new Date('2026-11-28T12:00:00Z');
const older = new Date('2026-11-01T09:00:00Z');
const recent = new Date('2026-11-20T09:00:00Z');

const sampleProblems: Diagnosis[] = [
    { id: 'diag-1', code: 'BA00.9', description: 'Ipertensione sintetica essenziale', system: 'ICD-11', date: older },
];

const sampleTherapies: Therapy[] = [
    {
        id: 'ther-1',
        patientId,
        drugName: 'Ramipril sintetico 5 mg',
        dosage: '1 compressa al mattino',
        atc: 'C09AA05',
        aic: '034123019',
        activePrinciple: 'Ramipril sintetico',
        motivation: 'Controllo pressorio sintetico',
        status: 'active',
        startDate: older,
        createdAt: older,
        version: 1,
    },
];

const sampleObservations: Observation[] = [
    {
        id: 'obs-1',
        patientId,
        codeSystem: 'LOINC',
        code: '8480-6',
        display: 'Pressione sistolica sintetica',
        unitSystem: 'UCUM',
        unitCode: 'mm[Hg]',
        value: 128,
        refHigh: '140',
        observedAt: older,
        createdAt: older,
    },
    {
        id: 'obs-2',
        patientId,
        codeSystem: 'LOINC',
        code: '8480-6',
        display: 'Pressione sistolica sintetica',
        unitSystem: 'UCUM',
        unitCode: 'mm[Hg]',
        value: 158,
        refHigh: '140',
        observedAt: recent,
        createdAt: recent,
    },
];

const sampleCheckups: Checkup[] = [
    {
        id: 'chk-1',
        patientId,
        title: 'Controllo cardiologico sintetico',
        notes: 'Portare diario pressorio sintetico',
        date: new Date('2026-12-15T09:00:00Z'),
        status: 'pending',
        createdAt: recent,
    },
];

const sampleVisit: ClinicalEntry = {
    id: 'entry-1',
    patientId,
    type: 'visit',
    title: 'Visita controllo sintetico',
    content: 'Paziente sintetica in compenso',
    recordedBy: 'Medico Sintetico',
    date: older,
    createdAt: older,
    updatedAt: older,
};

const samplePatient: Patient = {
    id: patientId,
    firstName: 'Ada',
    lastName: 'Sintetica',
    taxCode: 'SNTDAA75A41F205X',
    birthDate: new Date('1975-01-01T00:00:00Z'),
    address: 'Via Inventata 10',
    phone: '3330001122',
    diagnoses: sampleProblems,
    allergies: [{ substance: 'Penicillina sintetica', reaction: 'Orticaria sintetica' }],
    exemptions: ['031'],
    createdAt: older,
    updatedAt: recent,
};

async function renderSynoptic(overview: boolean) {
    const [{ PrivacyProvider }, { PatientSynopticSheet }] = await Promise.all([
        import('@/components/privacy-provider'),
        import('@/components/patient-synoptic-sheet'),
    ]);
    const summary = projectPatientSummary({
        patient: samplePatient,
        reference: projectVisitReference(patientId, [sampleVisit], readAt),
        readAt,
        entries: [sampleVisit],
        therapies: sampleTherapies,
        observations: sampleObservations,
        checkups: sampleCheckups,
        attachments: [],
        servicePrescriptions: [],
        servicePrescriptionItems: [],
        prostheticPrescriptions: [],
    });
    return renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientSynopticSheet, {
        problems: { data: sampleProblems, loading: false, error: null },
        therapies: { data: sampleTherapies, loading: false, error: null },
        measures: { data: sampleObservations, loading: false, error: null },
        checkups: { data: sampleCheckups, loading: false, error: null },
        diary: overview ? createElement('div', null, 'diario') : undefined,
        summary,
        openSource: () => {},
    })));
}

test('PrivacyBlur sfoca in proporzione al corpo del carattere, maschera diagnosi brevi e lascia cliccabili i comandi esterni', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const { default: PrivacyBlur } = await import('@/components/privacy-blur');
    const render = (props?: { interactive?: boolean; intensity?: 'sm' | 'md' | 'lg' }) => renderToStaticMarkup(PrivacyBlur({ ...props, children: 'dato sintetico' }));
    privacyState.isPrivacyMode = false;
    assert.equal(render(), '<span>dato sintetico</span>');
    privacyState.isPrivacyMode = true;
    const masked = render();
    assert.match(masked, /class="[^"]*\bliquid-blur\b[^"]*"[^>]*>.*Dato nascosto.*<span class="contents" aria-hidden="true" inert="">dato sintetico<\/span><\/span>$/u);
    assert.doesNotMatch(masked, /\bblur-\[[35]px\]/u);
    assert.doesNotMatch(render({ intensity: 'sm' }), /\bblur-\[3px\]/u);
    assert.match(render({ interactive: true }), /data-privacy-interactive="true"/u);
    assert.doesNotMatch(render({ interactive: true }), /inert|aria-hidden/u);
    const css = readFileSync('app/globals.css', 'utf8');
    assert.match(css, /\.liquid-blur \{[^}]*filter: blur\(max\([^)]*em\)\)[^}]*[^-]user-select: none/u);
    assert.match(css, /\.liquid-blur:not\(\[data-privacy-interactive="true"\]\) \{[^}]*text-shadow:/u);
    assert.match(css, /\.liquid-blur \[inert\] \{[^}]*pointer-events: none/u);
});

test('Diario globale, scelta codice ICD e intestazione fonte: coprono i dati e non alterano il titolo a modalità spenta', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const [{ PrivacyProvider }, { DiarioArea }, { DiagnosisCodeChoice }, { InkSectionHeading }] = await Promise.all([
        import('@/components/privacy-provider'),
        import('@/components/kree8/areas/diario-area'),
        import('@/components/diagnosis-code-choice'),
        import('@/components/ui/ink-state'),
    ]);
    const renderDiary = () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(DiarioArea, {
        diaryState: {
            status: 'ready',
            patientCount: 1,
            activeCount: 1,
            entries: [{
                id: 'e1', patientId, patientName: 'Ada Sintetica', patientCode: 'SNTDAA75A41F205X',
                patientHref: `/patients/${patientId}`, title: 'Visita sintetica', preview: 'Decorso sintetico',
                dateLabel: '01 nov', typeLabel: 'Visita', attachmentCount: 0, deleted: false,
                presentation: { source: 'Referto esterno sintetico', author: 'Dott. Sintetico', registration: 'Registrata da Dott. Sintetico', state: 'recorded', stateLabel: 'Registrata' },
            }],
        },
        onOpenArea: () => {},
        onSelectPatient: () => {},
    })));
    const renderCodes = () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(DiagnosisCodeChoice, {
        id: 'cod', locked: false, documentCode: 'ZQ99', documentSystem: 'ICD-10-ZQ',
        options: [{ code: 'BA00.9', title: 'Ipertensione sintetica' }], selected: '', chooseCode: () => {},
    })));
    privacyState.isPrivacyMode = false;
    assert.match(visibleText(stripMaskedSubtrees(renderDiary())), /Referto esterno sintetico[\s\S]*Registrata da Dott\. Sintetico/u);
    assert.match(visibleText(stripMaskedSubtrees(renderCodes())), /ZQ99[\s\S]*ICD-10-ZQ[\s\S]*BA00\.9[\s\S]*Ipertensione sintetica/u);
    privacyState.isPrivacyMode = true;
    for (const token of ['Referto esterno sintetico', 'Registrata da Dott. Sintetico', 'Dott. Sintetico', 'Ada Sintetica']) {
        assert.equal(visibleText(stripMaskedSubtrees(renderDiary())).includes(token), false, `Diario globale espone: ${token}`);
    }
    for (const token of ['ZQ99', 'ICD-10-ZQ', 'BA00.9', 'Ipertensione sintetica']) {
        assert.equal(visibleText(stripMaskedSubtrees(renderCodes())).includes(token), false, `Scelta codice espone: ${token}`);
    }
    const heading = renderToStaticMarkup(InkSectionHeading({ count: 3, children: 'Titolo' }));
    assert.match(heading, /<span data-section-count="">3<\/span>/u);
    assert.match(readFileSync('app/globals.css', 'utf8'), /\.lume-section-heading > span\[data-section-count\]/u);
});

test('Riepilogo: in modalità riservata copre parametri recenti, codici problemi, ATC terapie, controlli e sparkline', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const sentinels = [
        'Ipertensione sintetica essenziale',
        'BA00.9',
        'Ramipril sintetico',
        '1 compressa al mattino',
        'C09AA05',
        'Pressione arteriosa sistolica',
        '158',
        'mmHg',
        '+30',
        'Controllo cardiologico sintetico',
        'Penicillina sintetica',
        '031',
    ];
    for (const overview of [true, false]) {
        privacyState.isPrivacyMode = false;
        const offHtml = await renderSynoptic(overview);
        const offText = visibleText(stripMaskedSubtrees(offHtml));
        for (const token of sentinels) {
            assert.equal(offText.includes(token), true, `con modalità spenta (overview=${overview}) deve mostrare ${token}`);
        }
        if (overview) assert.match(stripMaskedSubtrees(offHtml), /<polyline\b/u, 'con modalità spenta lo sparkline è visibile');

        privacyState.isPrivacyMode = true;
        const onHtml = await renderSynoptic(overview);
        const clearHtml = stripMaskedSubtrees(onHtml);
        const clearText = visibleText(clearHtml);
        const clearAttrs = attributeValues(clearHtml).join(' ');
        for (const token of [...sentinels, 'alto', 'basso']) {
            assert.equal(clearText.includes(token), false, `in modalità riservata (overview=${overview}) trapela nel testo: ${token}`);
            assert.equal(clearAttrs.includes(token), false, `in modalità riservata (overview=${overview}) trapela negli attributi: ${token}`);
        }
        assert.doesNotMatch(clearHtml, /<polyline\b/u, `in modalità riservata (overview=${overview}) lo sparkline SVG resta scoperto`);
    }
});

test('protezione Riepilogo: nessuna cella clinica resta scoperta in modalità riservata', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const { PatientProfileNotesView } = await import('@/components/patient-profile-notes');
    const [{ PrivacyProvider }, { PatientSynopticSheet }] = await Promise.all([
        import('@/components/privacy-provider'),
        import('@/components/patient-synoptic-sheet'),
    ]);
    const summary = projectPatientSummary({
        patient: samplePatient,
        reference: projectVisitReference(patientId, [sampleVisit], readAt),
        readAt,
        entries: [sampleVisit],
        therapies: sampleTherapies,
        observations: sampleObservations,
        checkups: sampleCheckups,
        attachments: [],
        servicePrescriptions: [],
        servicePrescriptionItems: [],
        prostheticPrescriptions: [],
    });
    privacyState.isPrivacyMode = true;
    for (const overview of [true, false]) {
        const html = renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientSynopticSheet, {
            problems: { data: sampleProblems, loading: false, error: null },
            therapies: { data: sampleTherapies, loading: false, error: null },
            measures: { data: sampleObservations, loading: false, error: null },
            checkups: { data: sampleCheckups, loading: false, error: null },
            notesContent: createElement(PatientProfileNotesView, { value: { state: 'available', notes: 'Nota sintetica protetta nel riepilogo' } }),
            diary: overview ? createElement('div', null, 'diario') : undefined,
            summary,
            openSource: () => {},
        })));
        const leakedCells = unmaskedTableCells(html);
        assert.deepEqual(leakedCells, [], `celle scoperte nel Riepilogo (overview=${overview}): ${leakedCells.join(' | ')}`);
        assert.equal(visibleText(stripMaskedSubtrees(html)).includes('Nota sintetica protetta nel riepilogo'), false);
    }
});

test('scheda paziente: anagrafica, note in cartella, timeline, suggerimenti e azioni coprono i dati in modalità riservata', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const [
        { PrivacyProvider },
        { PatientIdentityLens },
        { PatientProfileNotesView },
        { ClinicalRiverTimeline },
        { default: FollowupSuggestions },
        { AttentionGroup },
        { TimelineEntryCard },
        { default: DocumentViewer },
    ] = await Promise.all([
        import('@/components/privacy-provider'),
        import('@/components/patient-identity-lens'),
        import('@/components/patient-profile-notes'),
        import('@/components/clinical-river-timeline'),
        import('@/components/followup-suggestions'),
        import('@/components/attention-group'),
        import('@/components/timeline-entry-card'),
        import('@/components/document-viewer'),
    ]);

    const checks: Array<{ name: string; render: () => string; sentinels: string[] }> = [
        {
            name: 'Anagrafica',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientIdentityLens, {
                domain: 'anagrafica',
                patient: samplePatient,
                ageLabel: '51 anni',
                birthDateLabel: '01/01/1975',
                diagnoses: sampleProblems,
                exemptions: ['031'],
            }))),
            sentinels: ['Ada Sintetica', 'SNTDAA75A41F205X', '01/01/1975', '51 anni', 'Via Inventata 10', '3330001122'],
        },
        {
            name: 'Note in cartella',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(PatientProfileNotesView, {
                value: { state: 'available', notes: 'Anamnesi sintetica riservata con dettaglio sensibile' },
            }))),
            sentinels: ['Anamnesi sintetica riservata con dettaglio sensibile'],
        },
        {
            name: 'Timeline clinica',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(ClinicalRiverTimeline, {
                entries: [sampleVisit],
                checkups: sampleCheckups,
                documentInsights: [],
            }))),
            sentinels: ['Visita controllo sintetico', 'Controllo cardiologico sintetico', 'Portare diario pressorio sintetico'],
        },
        {
            name: 'Follow-up suggeriti',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(FollowupSuggestions, {
                patientId,
                suggestions: [{
                    id: 'sug-1',
                    label: 'Eco doppler carotideo sintetico',
                    excerpt: 'Si consiglia controllo a 6 mesi sintetico',
                    status: 'planned',
                    temporality: 'future',
                    origin: 'document',
                    citation: { sourceId: 'src-1', documentInsightId: 'ins-1', fileName: 'referto_carotidi_sintetico.pdf', documentDate: '2026-11-10', snippet: 'controllo a 6 mesi' },
                }],
                existingTitles: [],
            }))),
            sentinels: ['Eco doppler carotideo sintetico', 'Si consiglia controllo a 6 mesi sintetico', 'referto_carotidi_sintetico.pdf'],
        },
        {
            name: 'Gruppo attenzione',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(AttentionGroup, {
                group: {
                    prescriptionId: 'rx-1',
                    prescribedAt: older,
                    loops: [{
                        kind: 'results_pending',
                        patientId,
                        label: 'Emocromo sintetico',
                        sourceRef: { type: 'service_prescription_item', id: 'item-1', prescriptionId: 'rx-1', serviceName: 'Emocromo sintetico' },
                        status: { elapsedDays: 12, sinceDate: older },
                        suggestedAction: 'insert_results',
                    }],
                },
                items: new Map([['item-1', {
                    id: 'item-1',
                    patientId,
                    prescriptionId: 'rx-1',
                    ordinal: 0,
                    status: 'booked' as const,
                    serviceName: 'Emocromo sintetico',
                    matchStatus: 'manual' as const,
                    version: 1,
                    createdAt: older,
                }]]),
                onInsertResult: () => {},
            }))),
            sentinels: ['Emocromo sintetico'],
        },
        {
            name: 'Voce diario',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(TimelineEntryCard, {
                patientDiary: true,
                entry: {
                    ...sampleVisit,
                    metadata: { authorName: 'Dott. Autore Sintetico', title: 'Scala MMSE sintetica', score: 26, interpretation: 'Valore nella norma sintetica' },
                    attachments: ['att-1'],
                },
                files: new Map([['att-1', { id: 'att-1', patientId, name: 'allegato_sintetico.pdf', type: 'application/pdf', size: 100, path: 'p', createdAt: older }]]),
                onViewAttachment: () => {},
                onDelete: () => {},
            }))),
            sentinels: ['Visita controllo sintetico', 'allegato_sintetico.pdf', 'Medico Sintetico', 'Scala MMSE sintetica', 'Valore nella norma sintetica'],
        },
        {
            name: 'Visualizzatore documento',
            render: () => renderToStaticMarkup(createElement(PrivacyProvider, null, createElement(DocumentViewer, {
                fileName: 'referto_originale_sintetico.pdf',
                inline: true,
                pending: createElement('p', null, 'Attesa'),
                onClose: () => {},
            }))),
            sentinels: ['referto_originale_sintetico.pdf'],
        },
    ];

    for (const check of checks) {
        privacyState.isPrivacyMode = false;
        const offClear = visibleText(stripMaskedSubtrees(check.render()));
        for (const token of check.sentinels) {
            assert.equal(offClear.includes(token), true, `${check.name} (spenta) deve mostrare ${token}`);
        }
        privacyState.isPrivacyMode = true;
        const onHtml = check.render();
        const clearHtml = stripMaskedSubtrees(onHtml);
        const clearText = visibleText(clearHtml);
        const clearAttrs = attributeValues(clearHtml).join(' ');
        for (const token of check.sentinels) {
            assert.equal(clearText.includes(token), false, `${check.name} (accesa) espone nel testo: ${token}`);
            assert.equal(clearAttrs.includes(token), false, `${check.name} (accesa) espone negli attributi: ${token}`);
        }
    }
});

test('registri della scheda: parametri, terapie, prestazioni, protesica, sintesi e modale coprono i dati in modalità riservata', async context => {
    context.after(() => { privacyState.isPrivacyMode = false; });
    const [
        { PrivacyProvider },
        { ToastProvider },
        { ConfirmProvider },
        { RuntimeTwinDesignProvider },
        { default: ObservationManager },
        { default: TherapyManager },
        { default: ServicePrescriptionManager },
        { default: ProstheticPrescriptionManager },
        { default: DocumentInsightsPanel },
        { default: PatientActionModal },
    ] = await Promise.all([
        import('@/components/privacy-provider'),
        import('@/components/ui/toast-provider'),
        import('@/components/ui/confirm-dialog'),
        import('@/components/runtime-twin-design'),
        import('@/components/observation-manager'),
        import('@/components/therapy-manager'),
        import('@/components/service-prescription-manager'),
        import('@/components/prosthetic-prescription-manager'),
        import('@/components/document-insights-panel'),
        import('@/components/patient-action-modal'),
    ]);
    const wrap = (node: ReturnType<typeof createElement>) => renderToStaticMarkup(
        createElement(RuntimeTwinDesignProvider, null,
            createElement(ToastProvider, null,
                createElement(ConfirmProvider, null,
                    createElement(PrivacyProvider, null, node)))),
    );
    const noop = () => {};
    const checks: Array<{ name: string; render: () => string; sentinels: string[] }> = [
        {
            name: 'Parametri',
            render: () => wrap(createElement(ObservationManager, {
                patientId,
                records: [
                    { ...sampleObservations[0]!, id: 'obs-c1', code: 'CUSTOM-999', display: 'Ferritina sintetica', value: 128 },
                    { ...sampleObservations[1]!, id: 'obs-c2', code: 'CUSTOM-999', display: 'Ferritina sintetica', value: 158 },
                ],
                observationsLoading: false,
                observationsError: null,
                refresh: noop,
            })),
            sentinels: ['Ferritina sintetica', '158', '+30', 'Alto'],
        },
        {
            name: 'Terapie',
            render: () => wrap(createElement(TherapyManager, {
                patientId,
                patient: samplePatient,
                register: { data: { records: sampleTherapies, readAt }, loading: false, error: null, refresh: noop },
            })),
            sentinels: ['Ramipril sintetico 5 mg', 'C09AA05', '034123019', '1 compressa al mattino', 'Controllo pressorio sintetico'],
        },
        {
            name: 'Prestazioni',
            render: () => wrap(createElement(ServicePrescriptionManager, {
                patientId,
                register: {
                    data: [{
                        id: 'sp-1', patientId, prescribedAt: older, status: 'booked', category: 'lab',
                        serviceName: 'Profilo lipidico sintetico', serviceCode: '90.14.1', provider: 'Laboratorio sintetico',
                        requestReference: 'NRE998877', clinicalQuestion: 'Dislipidemia sintetica', outcomeNote: 'Esito sintetico',
                        notes: 'Nota prestazione sintetica', source: 'manual', version: 1, createdAt: older,
                    }],
                    items: [{
                        id: 'spi-1', patientId, prescriptionId: 'sp-1', ordinal: 0, status: 'booked',
                        serviceName: 'Colesterolo LDL sintetico', serviceCode: '90.14.2', matchStatus: 'manual', version: 1, createdAt: older,
                    }],
                    loading: false, error: null, refresh: noop,
                },
            })),
            sentinels: ['Profilo lipidico sintetico', '90.14.1', 'Laboratorio sintetico', 'NRE998877', 'Dislipidemia sintetica', 'Colesterolo LDL sintetico', '90.14.2'],
        },
        {
            name: 'Protesica',
            render: () => wrap(createElement(ProstheticPrescriptionManager, {
                patientId,
                register: {
                    data: [{
                        id: 'pp-1', patientId, prescribedAt: older, status: 'prescribed', category: 'standard',
                        isoCode: '12.22.03.006', description: 'Carrozzina leggera sintetica', measures: 'Seduta 42 cm sintetica',
                        clinicalReason: 'Limitazione deambulazione sintetica', regionalPrescriptionId: 'PRAT-7766',
                        supplier: 'Ortopedia sintetica', collaudoOutcome: 'Conforme sintetico', notes: 'Nota ausilio sintetica',
                        source: 'manual', version: 1, createdAt: older,
                    }],
                    loading: false, error: null, refresh: noop,
                },
            })),
            sentinels: ['Carrozzina leggera sintetica', '12.22.03.006', 'Seduta 42 cm sintetica', 'Limitazione deambulazione sintetica', 'PRAT-7766', 'Ortopedia sintetica'],
        },
        {
            name: 'Sintesi documentali',
            render: () => wrap(createElement(DocumentInsightsPanel, {
                patient: {
                    ...samplePatient,
                    documentInsights: [{
                        id: 'ins-1', date: older, fileName: 'dimissione_cardiologia_sintetica.pdf',
                        rawMarkdown: 'Testo sorgente sintetico',
                        summary: 'Sintesi clinica sintetica',
                        extractedData: { diagnoses: [{ code: 'BA00.9', description: 'Ipertensione estratta', system: 'ICD-11' }], medications: ['Ramipril estratto'] },
                    }],
                },
            })),
            sentinels: ['dimissione_cardiologia_sintetica.pdf'],
        },
        {
            name: 'Modale azioni paziente',
            render: () => wrap(createElement(PatientActionModal, {
                isOpen: true, onClose: noop, onConfirm: async () => {}, patientName: 'Ada Sintetica', actionType: 'export',
            })),
            sentinels: ['Ada Sintetica'],
        },
    ];
    for (const check of checks) {
        privacyState.isPrivacyMode = false;
        const offClear = visibleText(stripMaskedSubtrees(check.render()));
        for (const token of check.sentinels) {
            assert.equal(offClear.includes(token), true, `${check.name} (spenta) deve mostrare ${token}`);
        }
        privacyState.isPrivacyMode = true;
        const clearHtml = stripMaskedSubtrees(check.render());
        const clearText = visibleText(clearHtml);
        const clearAttrs = attributeValues(clearHtml).join(' ');
        for (const token of check.sentinels) {
            assert.equal(clearText.includes(token), false, `${check.name} (accesa) espone nel testo: ${token}`);
            assert.equal(clearAttrs.includes(token), false, `${check.name} (accesa) espone negli attributi: ${token}`);
        }
    }
});
