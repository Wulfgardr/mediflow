import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { buildPatientReport } from './report-service';

async function renderReport(
    patient: unknown,
    entries: unknown[],
    lastScales: unknown[],
    therapies: unknown[],
    observations: unknown[],
) {
    const report = await buildPatientReport(
        patient as never,
        entries as never,
        lastScales as never,
        therapies as never,
        observations as never,
    );
    const pdf = await getDocument({ data: report.bytes.slice(), verbosity: 0 }).promise;
    const pages: string[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const content = await (await pdf.getPage(pageNumber)).getTextContent();
        pages.push(content.items.flatMap((item: { str?: string }) => item.str?.trim() ? [item.str.trim()] : []).join(' '));
    }
    await pdf.destroy();
    return { filename: report.filename, pages, text: pages.join(' ') };
}

const count = (text: string, part: string) => text.split(part).length - 1;

test('scale report preserves stored wording and shows only the recorded interpretation version', async () => {
    const { prepareScaleSubmission } = await import('./scale-submission');
    const { SCALES } = await import('./scale-definitions');
    for (const id of ['gds', 'adl', 'iadl', 'tinetti-poma28-v1']) {
        const submission = prepareScaleSubmission(id, Object.fromEntries(SCALES[id].questions.map(q => [q.id, 0])));
        const current = { id: 'synthetic-current', patientId: 'synthetic', type: 'scale',
            date: new Date('2026-10-08T00:00:00Z'), ...submission };
        const legacy = { ...current, id: 'synthetic-legacy', content: 'Originale',
            metadata: { title: 'GDS', score: 6, interpretation: 'Depressione Lieve (6-10)' } };
        const before = JSON.stringify([current, legacy]);
        const { text } = await renderReport({ firstName: 'Synthetic', lastName: 'Scale', taxCode: demoIdentifier(131), diagnoses: [] }, [], [current, legacy], [], []);
        assert.ok(text.includes(`${submission.metadata.interpretation} Versione interpretazione: ${submission.metadata.interpretationVersion}`));
        assert.ok(text.endsWith('GDS 6 Depressione Lieve (6-10)'));
        assert.equal(count(text, 'Versione interpretazione:'), 1);
        assert.equal(JSON.stringify([current, legacy]), before);
    }
});

test('generatePatientReport renders ICD, therapy, diary, observations and scales across pages', async () => {
    const patient = {
        firstName: 'XINPUT',
        lastName: 'zsample',
        taxCode: demoIdentifier(56),
        address: 'Via Demo 1',
        phone: '3000000001',
        caregiver: 'Xdemo Zsample',
        monitoringProfile: 'taken_in_charge',
        notes: 'Nota clinica estesa '.repeat(12),
        diagnoses: [
            {
                system: 'ICD-10',
                code: 'I10',
                description: 'Ipertensione essenziale',
                date: '2025-03-10T00:00:00Z',
            },
        ],
    };

    const entries = Array.from({ length: 31 }, (_, index) => ({
        id: `entry-${index}`,
        patientId: 'patient-1',
        date: new Date(`2025-03-${String((index % 9) + 10).padStart(2, '0')}T08:00:00Z`),
        type: 'note',
        title: `Nota ${index}`,
        content: `Contenuto diario ${index}.`,
        createdAt: new Date('2025-03-10T00:00:00Z'),
        updatedAt: new Date('2025-03-10T00:00:00Z'),
    }));

    const diaryEntries = [
        {
            id: 'entry-scale',
            patientId: 'patient-1',
            date: new Date('2025-03-12T00:00:00Z'),
            type: 'scale',
            title: 'Scala',
            content: 'Non deve finire nel diario',
            createdAt: new Date('2025-03-10T00:00:00Z'),
            updatedAt: new Date('2025-03-10T00:00:00Z'),
        },
        {
            id: 'entry-deleted',
            patientId: 'patient-1',
            date: new Date('2025-03-12T00:00:00Z'),
            type: 'note',
            title: 'Cancellata',
            content: 'Non deve finire nel diario',
            createdAt: new Date('2025-03-10T00:00:00Z'),
            updatedAt: new Date('2025-03-10T00:00:00Z'),
            deletedAt: new Date('2025-03-13T00:00:00Z'),
        },
        ...entries,
    ];

    const lastScales = [
        {
            id: 'scale-1',
            patientId: 'patient-1',
            date: new Date('2025-03-11T00:00:00Z'),
            type: 'scale',
            title: 'MMSE',
            content: 'Score',
            metadata: { title: 'MMSE', score: '28/30', interpretation: 'Nella norma' },
            createdAt: new Date('2025-03-10T00:00:00Z'),
            updatedAt: new Date('2025-03-10T00:00:00Z'),
        },
    ];

    const therapies = [
        {
            id: 'therapy-1',
            patientId: 'patient-1',
            drugName: 'Ramipril',
            activePrinciple: 'Ramipril',
            dosage: '5 mg/die',
            motivation: 'Controllo pressorio',
            status: 'active',
            startDate: new Date('2025-03-01T00:00:00Z'),
            createdAt: new Date('2025-03-01T00:00:00Z'),
        },
        {
            id: 'therapy-2',
            patientId: 'patient-1',
            drugName: 'Farmaco chiuso',
            dosage: '1 cp',
            status: 'completed',
            startDate: new Date('2025-02-01T00:00:00Z'),
            createdAt: new Date('2025-02-01T00:00:00Z'),
        },
    ];

    const observations = [
        {
            id: 'obs-1',
            patientId: 'patient-1',
            codeSystem: 'LOINC',
            code: '8480-6',
            display: 'Pressione sistolica',
            value: '138',
            unitCode: 'mm[Hg]',
            notes: 'Controllo domiciliare',
            observedAt: new Date('2025-03-13T00:00:00Z'),
            createdAt: new Date('2025-03-13T00:00:00Z'),
        },
    ];

    const { filename, pages, text } = await renderReport(patient, diaryEntries, lastScales, therapies, observations);

    assert.match(filename, /^Report_Zsample_Xinput_\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.ok(pages.length > 1, 'expected report pagination to add at least one page');
    assert.ok(text.includes('Scheda Clinica'));
    assert.ok(text.includes('Zsample Xinput'));
    for (const field of [expandDemoIdentifiers('Codice Fiscale: CF_TEST_00000056'), 'Telefono: 3000000001', 'Caregiver: Xdemo Zsample',
        'Indirizzo: Via Demo 1', 'Profilo: Presa in Carico', 'Note Globali:', patient.notes.trim()]) {
        assert.ok(text.includes(field), field);
    }
    const sections = ['Esenzioni:', 'Allergie', 'Diagnosi ICD', 'Terapia Farmacologica Attiva', 'Diario Clinico (Ultime Attività)',
        'Osservazioni Codificate (LOINC + UCUM)', 'Valutazioni Recenti (Scale)'];
    const sectionPositions = sections.map((section) => text.indexOf(section));
    assert.ok(sectionPositions.every((position, index) => position > (sectionPositions[index - 1] ?? -1)), 'sections keep their order');

    assert.ok(text.includes('Sistema Codice Descrizione Registrata il ICD-10 I10 Ipertensione essenziale 10/03/2025'));
    assert.ok(text.includes('Ramipril Ramipril 5 mg/die Controllo pressorio'));
    assert.ok(!text.includes('Farmaco chiuso'));
    assert.ok(text.includes('13/03/2025 LOINC 8480-6 Pressione sistolica 138 mm[Hg] Controllo domiciliare'));
    assert.ok(text.includes('11/03/2025 MMSE 28/30 Nella norma'));

    const diaryPositions = entries.slice(0, 30).map((entry) => text.indexOf(entry.content));
    assert.ok(diaryPositions.every((position, index) => position > (diaryPositions[index - 1] ?? -1)), 'diary rows keep their order');
    assert.ok(!text.includes(entries[30].content), 'the diary keeps at most 30 entries');
    assert.equal(count(text, 'NOTE Contenuto diario'), 30);
    assert.ok(!text.includes('Non deve finire nel diario'));
    assert.ok(!text.includes('SCALE'));
    assert.ok(count(text, 'Data Tipo Contenuto') > 1, 'the diary header repeats on every page it spans');
});

test('generatePatientReport renders explicit empty states when data is missing', async () => {
    const patient = {
        firstName: 'Xdemo',
        lastName: 'Zcase',
        taxCode: demoIdentifier(1),
        address: '',
        phone: '',
        monitoringProfile: 'episodic',
        diagnoses: [],
    };

    const { pages, text } = await renderReport(patient, [], [], [], []);

    assert.equal(pages.length, 1);
    assert.ok(text.includes('Profilo: Estemporanea'));
    assert.ok(text.includes('Indirizzo: N/D'));
    assert.ok(text.includes('Nessuna diagnosi ICD presente.'));
    assert.ok(text.includes('Nessuna terapia attiva registrata.'));
    assert.ok(text.includes('Nessun elemento nel diario clinico.'));
    assert.ok(text.includes('Nessuna osservazione codificata disponibile.'));
    assert.ok(text.includes('Nessuna valutazione recente disponibile.'));
    assert.ok(!text.includes('Sistema Codice'));
});

/* WUL-327: lo zero è un punteggio valido e non deve degradare a '-'. */
test('generatePatientReport rende lo zero valido e conserva il segnaposto per i punteggi assenti', async () => {
    const patient = {
        firstName: 'Xone',
        lastName: 'Casoy',
        taxCode: demoIdentifier(64),
        monitoringProfile: 'episodic',
        diagnoses: [],
    };

    const scaleWith = (id: string, score: unknown) => ({
        id,
        patientId: 'patient-2',
        date: new Date('2025-03-11T00:00:00Z'),
        type: 'scale',
        title: 'Scala',
        content: 'Score',
        metadata: { title: 'PPS', score, interpretation: 'Stabile' },
        createdAt: new Date('2025-03-10T00:00:00Z'),
        updatedAt: new Date('2025-03-10T00:00:00Z'),
    });

    const lastScales = [
        scaleWith('scale-zero', 0),
        scaleWith('scale-zero-string', '0'),
        scaleWith('scale-nonzero', 28),
        scaleWith('scale-text', '28/30'),
        scaleWith('scale-nan', Number.NaN),
        scaleWith('scale-missing', undefined),
        scaleWith('scale-empty', ''),
        scaleWith('scale-whitespace', '   '),
    ];

    const { text } = await renderReport(patient, [], lastScales, [], []);

    const scores = text.split('11/03/2025 PPS ').slice(1).map((row) => row.replace(/ ?Stabile.*$/u, ''));
    assert.deepEqual(scores, ['0', '0', '28', '28/30', '-', '-', '-', '']);
});

test('the report says the diagnoses cannot be read instead of reporting none', async () => {
    const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
    const { UNREADABLE_LIST_SUMMARY } = await import('./encrypted-list');
    const unreadable = await renderReport({ firstName: 'Synthetic', lastName: 'Locked', taxCode: demoIdentifier(83), diagnoses: LOCKED_DATA_PLACEHOLDER }, [], [], [], []);
    assert.ok(unreadable.text.includes(UNREADABLE_LIST_SUMMARY.diagnoses));
    assert.ok(!unreadable.text.includes('Nessuna diagnosi ICD presente.'));
    assert.ok(!unreadable.text.includes('Sistema Codice'));
    const empty = await renderReport({ firstName: 'Synthetic', lastName: 'Empty', taxCode: demoIdentifier(136) }, [], [], [], []);
    assert.ok(empty.text.includes('Nessuna diagnosi ICD presente.'));
});

test('Italian accents survive and symbols outside the PDF font become readable text instead of failing the report', async () => {
    const { text } = await renderReport(
        { firstName: 'Xalpphà', lastName: 'Città', taxCode: demoIdentifier(73), diagnoses: [] },
        [{ id: 'entry-1', date: new Date('2025-03-10T08:00:00Z'), type: 'note', content: 'PA ≥ 140 → ridurre, Kř ≤ 5, β-bloccante 50 μg, ☃ più è già' }],
        [], [], [],
    );
    assert.ok(text.includes('Città Xalpphà'));
    assert.match(text, /PA >= 140 -> ridurre, Kr <= 5, beta-bloccante 50 [\u00b5\u03bc]g, \? più è già/u);
});

test('the report prints the allergies and tells apart present, none recorded and unreadable', async () => {
    const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
    const render = async (allergies: unknown) => (await renderReport({ firstName: 'Synthetic', lastName: 'Allergy', taxCode: demoIdentifier(138), allergies }, [], [], [], [])).text;
    const none = 'Nessuna allergia registrata.';
    const unreadable = 'Allergie non leggibili: elenco non riportato.';

    const present = await render([
        { substance: 'Penicillina', reaction: 'Orticaria', severity: 'severe', attestation: { status: 'reported', by: 'patient' } },
        { substance: 'Lattice' },
    ]);
    assert.ok(present.includes('• Penicillina · Riferito · paziente · Orticaria · Grave'), present);
    assert.ok(present.includes('Grave • Lattice Diagnosi ICD'));
    assert.ok(present.indexOf('Penicillina') < present.indexOf('Diagnosi ICD'));
    assert.ok(!present.includes(none) && !present.includes(unreadable));

    const long = await render([{ substance: 'β-lattamici', reaction: 'reazione estesa '.repeat(28).trim(), severity: 'severe' }, { substance: 'Lattice' }]);
    assert.ok(long.includes('• beta-lattamici · reazione estesa'), long);
    assert.equal(count(long, '•'), 2);

    const many = await render(Array.from({ length: 100 }, (_, index) => ({ substance: `Sostanza ${index} fine` })));
    for (let index = 0; index < 100; index += 1) assert.ok(many.includes(`Sostanza ${index} fine`));

    for (const empty of [undefined, null, []]) {
        const text = await render(empty);
        assert.ok(text.includes(none) && !text.includes(unreadable));
    }
    for (const locked of [LOCKED_DATA_PLACEHOLDER, [{ reaction: 'Senza sostanza' }]]) {
        const text = await render(locked);
        assert.ok(text.includes(unreadable) && !text.includes(none));
    }
});

test('the report prints the exemptions and tells apart present, none recorded and unreadable', async () => {
    const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
    const render = async (exemptions: unknown) => (await renderReport({ firstName: 'Synthetic', lastName: 'Exempt', taxCode: demoIdentifier(68), exemptions }, [], [], [], [])).text;
    const none = 'Esenzioni: Nessuna registrata';
    const unreadable = 'Esenzioni: Non leggibili, elenco non riportato';

    const present = await render(['013', 'E01']);
    assert.ok(present.includes('Esenzioni: 013, E01'), present);
    assert.ok(!present.includes(none) && !present.includes(unreadable));
    for (const empty of [undefined, []]) {
        const text = await render(empty);
        assert.ok(text.includes(none) && !text.includes(unreadable));
    }
    const locked = await render(LOCKED_DATA_PLACEHOLDER);
    assert.ok(locked.includes(unreadable) && !locked.includes(none));
});

test('the report names the identifier for what it is and does not fail without one', async () => {
    const render = async (identity: Record<string, unknown>) =>
        (await renderReport({ firstName: 'Synthetic', lastName: 'Identifier', ...identity }, [], [], [], [])).text;
    for (const [identity, printed] of [
        [{ taxCode: demoIdentifier(85), identifierType: 'cf' }, expandDemoIdentifiers('Codice Fiscale: CF_TEST_00000085')],
        [{ taxCode: demoIdentifier(171), identifierType: 'stp' }, expandDemoIdentifiers('STP: STP_TEST_0000171')],
        [{ taxCode: demoIdentifier(172) }, expandDemoIdentifiers('ENI: ENI_TEST_0000172')],
        [{ taxCode: 'DOC_TEST3', identifierType: 'passport' }, 'Documento: DOC_TEST3'],
        [{ taxCode: 'SYN-0001', identifierType: 'other' }, 'Identificativo: SYN-0001'],
    ] as const) {
        const text = await render(identity);
        assert.ok(text.includes(printed), `${printed} in ${text}`);
        assert.equal(text.includes('Codice Fiscale:'), printed.startsWith('Codice Fiscale:'));
    }
    assert.ok((await render({ taxCode: '' })).includes('Codice Fiscale: N/D'));
    assert.ok((await render({ taxCode: null })).includes('Codice Fiscale: N/D'));
});
