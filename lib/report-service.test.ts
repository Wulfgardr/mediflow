import { demoIdentifier, expandDemoIdentifiers } from './fixtures/demo-identifiers.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument, OPS } from 'pdfjs-dist/legacy/build/pdf.mjs';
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
    const placed: PlacedText[] = [];
    const notePages: number[] = [];
    for (let pageNumber = 1; pageNumber <= pdf.numPages; pageNumber += 1) {
        const page = await pdf.getPage(pageNumber);
        const content = await page.getTextContent();
        const { fnArray, argsArray } = await page.getOperatorList();
        if (fnArray.some((operation: number, index: number) => operation === OPS.setFillRGBColor && Object.values(argsArray.at(index) ?? {}).join() === '255,252,235')) notePages.push(pageNumber);
        content.items.forEach((item: { str?: string; width?: number; transform?: number[] }) => {
            const [size = 0, , , , left = 0, baseline = 0] = item.transform ?? [];
            if (item.str?.trim()) placed.push({ page: pageNumber, str: item.str, left, right: left + (item.width ?? 0), baseline, size });
        });
        pages.push(content.items.flatMap((item: { str?: string }) => item.str?.trim() ? [item.str.trim()] : []).join(' '));
    }
    await pdf.destroy();
    return { filename: report.filename, pages, placed, notePages, text: pages.join(' ') };
}

type PlacedText = { page: number; str: string; left: number; right: number; baseline: number; size: number };

const A4 = { width: 595.28, height: 841.89 };
const SIDE_MARGIN = 14 * 72 / 25.4;
const EDGE_MARGIN = 12 * 72 / 25.4;

function assertInsideMargins(placed: PlacedText[]) {
    for (const item of placed) {
        assert.ok(item.left >= SIDE_MARGIN - 0.5 && item.right <= A4.width - SIDE_MARGIN + 0.5, `fuori dai margini laterali: ${JSON.stringify(item)}`);
        assert.ok(item.baseline >= EDGE_MARGIN && item.baseline + item.size <= A4.height - EDGE_MARGIN, `fuori dalla pagina: ${JSON.stringify(item)}`);
    }
}

function assertNoOverlap(placed: PlacedText[]) {
    placed.forEach((item, index) => {
        for (const other of placed.slice(index + 1)) {
            const covered = item.page === other.page && Math.abs(item.baseline - other.baseline) < Math.min(item.size, other.size) * 0.7
                && item.left < other.right - 0.5 && other.left < item.right - 0.5;
            assert.ok(!covered, `testi sovrapposti: ${JSON.stringify([item, other])}`);
        }
    });
}

function assertOnceInOrder(text: string, words: string[]) {
    const wanted = new Set(words);
    assert.deepEqual(text.split(/[\s,]+/u).filter((word) => wanted.has(word)), words);
}

const numbered = (prefix: string, length: number) => Array.from({ length }, (_, index) => `${prefix}${String(index).padStart(4, '0')}`);
const synthetic = (overrides: Record<string, unknown> = {}) => ({ firstName: 'Generico', lastName: 'Esempio', taxCode: demoIdentifier(7), ...overrides });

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

test('a note longer than a page continues on the next ones, every word once and on the same background', async () => {
    const words = numbered('nota', 2200);
    const { text, placed, notePages } = await renderReport(synthetic({ notes: words.join(' ') }), [], [], [], []);
    assertOnceInOrder(text, words);
    assert.equal(count(text, 'Note Globali:'), 1);
    assertInsideMargins(placed);
    assertNoOverlap(placed);
    const written = [...new Set(placed.filter((item) => item.str.includes('nota')).map((item) => item.page))];
    assert.ok(written.length >= 3, `pagine della nota: ${written}`);
    assert.deepEqual(notePages, written);
});

test('a note keeps every line whichever line falls at the bottom of the page', async () => {
    for (let length = 36; length <= 64; length += 1) {
        const lines = numbered('riga', length);
        const { text, placed, notePages } = await renderReport(synthetic({ notes: lines.join('\n') }), [], [], [], []);
        assertOnceInOrder(text, lines);
        assertInsideMargins(placed);
        assertNoOverlap(placed);
        assert.deepEqual(notePages, [...new Set(placed.filter((item) => item.str.includes('riga')).map((item) => item.page))], `${length} righe`);
    }
});

test('a note keeps unbroken words, accents, symbols and blank lines across pages', async () => {
    const unbroken = numbered('x', 1500).join('');
    const accented = 'perché più è già città àèìòù € § ° ½ ≥ β';
    const { text, placed } = await renderReport(synthetic({ notes: `${accented}\n${accented.normalize('NFD')}\nsopra\n\n\n\nsotto\n${unbroken}\nfine` }), [], [], [], []);
    assert.equal(count(text, 'perché più è già città àèìòù € § ° ½ >= beta'), 2, text.slice(0, 600));
    assert.equal(count(text.replace(/\s/gu, ''), unbroken), 1);
    const landmarks = placed.filter((item) => ['sopra', 'sotto', 'fine'].includes(item.str));
    assert.deepEqual(landmarks.map((item) => item.str), ['sopra', 'sotto', 'fine']);
    const [above = Number.NaN, below = Number.NaN] = landmarks.map((item) => item.baseline);
    assert.ok(Math.abs(above - below - 4 * 11.5) < 0.1);
    assertInsideMargins(placed);
    assertNoOverlap(placed);
    const spaced = await renderReport(synthetic({ notes: `inizio${'\n'.repeat(150)}termine` }), [], [], [], []);
    assertOnceInOrder(spaced.text, ['inizio', 'termine']);
    assertInsideMargins(spaced.placed);
});

test('long personal details wrap inside their column and push the next row down', async () => {
    const values = { phone: numbered('tel', 24), caregiver: numbered('care', 30), address: numbered('via', 40), taxCode: numbered('cod', 20) };
    const fields = Object.fromEntries(Object.entries(values).map(([field, words]) => [field, words.join(' ')]));
    const names = numbered('nome', 40);
    const { text, placed } = await renderReport(synthetic({ ...fields, firstName: names.join(' '), notes: 'annotazione' }), [], [], [], []);
    assert.equal(count(text, 'annotazione'), 1);
    for (const words of Object.values(values)) assertOnceInOrder(text, words);
    assertOnceInOrder(text.toLowerCase(), names);
    assertInsideMargins(placed);
    assertNoOverlap(placed);
    const unbroken = numbered('z', 40).join('');
    const single = await renderReport(synthetic({ lastName: unbroken, phone: unbroken, caregiver: unbroken, address: unbroken }), [], [], [], []);
    assertInsideMargins(single.placed);
    assertNoOverlap(single.placed);
});

test('letters the font would draw closer together never cross the column or the margin', async () => {
    const tight = 'AV'.repeat(60);
    const { placed } = await renderReport(synthetic({ phone: tight, caregiver: tight, address: tight, exemptions: [tight], notes: tight }), [], [], [], []);
    assertInsideMargins(placed);
    assertNoOverlap(placed);
});

test('no other block of the report loses text when it is longer than a page', async () => {
    const date = new Date('2025-03-10T08:00:00Z');
    const words = (prefix: string) => numbered(prefix, 900);
    const joined = (prefix: string) => words(prefix).join(' ');
    const { text, placed } = await renderReport(
        synthetic({ exemptions: words('esen'), allergies: Array.from({ length: 90 }, (_, index) => ({ substance: words('sost').slice(index * 10, index * 10 + 10).join(' ') })), diagnoses: [{ system: 'ICD-10', code: 'I10', description: joined('diag'), date: date.toISOString() }] }),
        [{ id: 'entry', date, type: 'note', content: joined('diar') }],
        [{ id: 'scale', date, type: 'scale', metadata: { title: joined('scal'), score: 1, interpretation: joined('inte') } }],
        [{ id: 'therapy', status: 'active', drugName: joined('farm'), dosage: '1', motivation: joined('moti') }],
        [{ id: 'observation', observedAt: date, codeSystem: 'LOINC', code: '8480-6', display: 'Parametro', value: 1, unitCode: '1', notes: joined('osse') }],
    );
    for (const prefix of ['esen', 'sost', 'diag', 'farm', 'moti', 'diar', 'osse', 'scal', 'inte']) assertOnceInOrder(text, words(prefix));
    assertInsideMargins(placed);
    assertNoOverlap(placed);
    const drug = numbered('d', 60).join('');
    const diagnosis = numbered('g', 60).join('');
    const scale = numbered('k', 60).join('');
    const unbroken = await renderReport(
        synthetic({ diagnoses: [{ system: 'ICD-10', code: 'I10', description: diagnosis, date: date.toISOString() }] }), [],
        [{ id: 'scale', date, type: 'scale', metadata: { title: scale, score: 1, interpretation: scale.toUpperCase() } }],
        [{ id: 'therapy', status: 'active', drugName: 'Farmaco', activePrinciple: drug, dosage: '1' }], [],
    );
    for (const [column, word] of [['d', drug], ['g', diagnosis], ['k', scale], ['K', scale.toUpperCase()]] as const) {
        const printed = unbroken.placed.filter((item) => new RegExp(`^[${column}\\d]+$`, 'u').test(item.str) && item.str.includes(column)).map((item) => item.str).join('');
        assert.equal(printed, word);
    }
    assertInsideMargins(unbroken.placed);
    assertNoOverlap(unbroken.placed);
});
