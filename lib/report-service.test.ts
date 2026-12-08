import test from 'node:test';
import assert from 'node:assert/strict';
import Module from 'node:module';

type AutoTableCall = {
    startY: number;
    head: string[][];
    body: string[][];
};

class FakeJsPDF {
    static instances: FakeJsPDF[] = [];
    static pageHeight = 160;

    internal = {
        pageSize: {
            width: 210,
            height: FakeJsPDF.pageHeight,
        },
    };

    lastAutoTable = { finalY: 0 };
    pageCount = 1;
    texts: string[] = [];
    autoTableCalls: AutoTableCall[] = [];
    savedFilename?: string;

    constructor() {
        this.internal.pageSize.height = FakeJsPDF.pageHeight;
        FakeJsPDF.instances.push(this);
    }

    setFillColor() { return this; }
    rect() { return this; }
    setFontSize() { return this; }
    setTextColor() { return this; }
    setFont() { return this; }
    setDrawColor() { return this; }
    line() { return this; }
    roundedRect() { return this; }

    text(value: string | string[]) {
        this.texts.push(Array.isArray(value) ? value.join('\n') : value);
        return this;
    }

    splitTextToSize(value: string, _width: number) {
        return value.length > 48 ? value.match(/.{1,48}/g) ?? [value] : [value];
    }

    addPage() {
        this.pageCount += 1;
        return this;
    }

    save(filename: string) {
        this.savedFilename = filename;
    }
}

const moduleWithLoad = Module as unknown as {
    _load: (request: string, parent: NodeModule | null, isMain: boolean) => unknown;
};

const originalLoad = moduleWithLoad._load;
moduleWithLoad._load = function load(request: string, parent: NodeModule | null, isMain: boolean) {
    if (request === 'jspdf') {
        return FakeJsPDF;
    }

    if (request === 'jspdf-autotable') {
        return (doc: FakeJsPDF, options: AutoTableCall) => {
            doc.autoTableCalls.push({
                startY: options.startY,
                head: options.head,
                body: options.body,
            });
            doc.lastAutoTable.finalY = options.startY + 10 + (options.body.length * 8);
        };
    }

    return originalLoad.call(this, request, parent, isMain);
};

process.on('exit', () => {
    moduleWithLoad._load = originalLoad;
});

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
        const doc = await renderReport({ firstName: 'Synthetic', lastName: 'Scale', diagnoses: [] }, [], [current, legacy], [], []);
        const rows = doc.autoTableCalls.find(call => call.head[0].includes('Interpretazione'))!.body;
        assert.equal(rows[0][3], `${submission.metadata.interpretation}\nVersione interpretazione: ${submission.metadata.interpretationVersion}`);
        assert.equal(rows[1][3], 'Depressione Lieve (6-10)');
        assert.equal(JSON.stringify([current, legacy]), before);
    }
});

async function renderReport(
    patient: unknown,
    entries: unknown[],
    lastScales: unknown[],
    therapies: unknown[],
    observations: unknown[],
) {
    FakeJsPDF.instances = [];
    const { generatePatientReport } = await import('./report-service');
    generatePatientReport(
        patient as never,
        entries as never,
        lastScales as never,
        therapies as never,
        observations as never,
    );
    const doc = FakeJsPDF.instances.at(-1);
    assert.ok(doc, 'expected one PDF document instance');
    return doc;
}

test('generatePatientReport renders ICD, therapy, diary, observations and scales across pages', async () => {
    FakeJsPDF.pageHeight = 140;

    const patient = {
        firstName: 'GIULIA',
        lastName: 'bianchi',
        taxCode: 'BNCGLI80A41H501T',
        address: 'Via Roma 1',
        phone: '3331234567',
        caregiver: 'Mario Bianchi',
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
        content: `Contenuto diario ${index}`,
        createdAt: new Date('2025-03-10T00:00:00Z'),
        updatedAt: new Date('2025-03-10T00:00:00Z'),
    }));

    const diaryEntries = [
        ...entries,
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

    const doc = await renderReport(patient, diaryEntries, lastScales, therapies, observations);

    assert.ok(doc.texts.includes('Bianchi Giulia'));
    assert.match(doc.savedFilename ?? '', /^Report_Bianchi_Giulia_\d{4}-\d{2}-\d{2}\.pdf$/);
    assert.ok(doc.pageCount > 1, 'expected report pagination to add at least one page');
    assert.ok(doc.texts.includes('Diagnosi ICD'));
    assert.ok(doc.texts.includes('Terapia Farmacologica Attiva'));
    assert.ok(doc.texts.includes('Diario Clinico (Ultime Attività)'));
    assert.ok(doc.texts.includes('Osservazioni Codificate (LOINC + UCUM)'));
    assert.ok(doc.texts.includes('Valutazioni Recenti (Scale)'));
    assert.equal(doc.autoTableCalls.length, 5);
    assert.deepEqual(doc.autoTableCalls[0].body[0], ['ICD-10', 'I10', 'Ipertensione essenziale', '10/03/2025']);
    assert.equal(doc.autoTableCalls[1].body.length, 1);
    assert.equal(doc.autoTableCalls[1].body[0][0], 'Ramipril');
    assert.equal(doc.autoTableCalls[2].body.length, 30);
    assert.ok(doc.autoTableCalls[2].body.every((row) => row[1] !== 'SCALE'));
    assert.equal(doc.autoTableCalls[3].body[0][2], '8480-6');
    assert.equal(doc.autoTableCalls[4].body[0][1], 'MMSE');
    // P2 records the existing PDF subset, including the 30-entry cap.
    assert.ok(doc.texts.includes(patient.taxCode));
    assert.ok(doc.texts.includes(patient.address));
    assert.ok(doc.texts.includes(patient.phone));
    assert.ok(doc.texts.includes(patient.caregiver));
    assert.ok(doc.texts.includes('Note Globali:'));
    assert.deepEqual(doc.autoTableCalls[1].body[0],
        ['Ramipril', 'Ramipril', '5 mg/die', 'Controllo pressorio']);
    assert.deepEqual(doc.autoTableCalls[2].body.map((row) => row[2]),
        entries.slice(0, 30).map((entry) => entry.content));
    assert.equal(doc.autoTableCalls[3].body[0][4], '138');
    assert.equal(doc.autoTableCalls[3].body[0][6], 'Controllo domiciliare');
}
);

test('generatePatientReport renders explicit empty states when data is missing', async () => {
    FakeJsPDF.pageHeight = 220;

    const patient = {
        firstName: 'Mario',
        lastName: 'Rossi',
        taxCode: 'RSSMRA80A01H501U',
        address: '',
        phone: '',
        monitoringProfile: 'episodic',
        diagnoses: [],
    };

    const doc = await renderReport(patient, [], [], [], []);

    assert.equal(doc.autoTableCalls.length, 0);
    assert.ok(doc.texts.includes('Estemporanea'));
    assert.ok(doc.texts.includes('Nessuna diagnosi ICD presente.'));
    assert.ok(doc.texts.includes('Nessuna terapia attiva registrata.'));
    assert.ok(doc.texts.includes('Nessun elemento nel diario clinico.'));
    assert.ok(doc.texts.includes('Nessuna osservazione codificata disponibile.'));
    assert.ok(doc.texts.includes('Nessuna valutazione recente disponibile.'));
}
);

/* WUL-327: lo zero è un punteggio valido e non deve degradare a '-'. */
test('generatePatientReport rende lo zero valido e conserva il segnaposto per i punteggi assenti', async () => {
    FakeJsPDF.pageHeight = 220;

    const patient = {
        firstName: 'Anna',
        lastName: 'Verdi',
        taxCode: 'VRDNNA80A41H501X',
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

    const doc = await renderReport(patient, [], lastScales, [], []);

    assert.equal(doc.autoTableCalls.length, 1);
    const scores = doc.autoTableCalls[0].body.map((row) => row[2]);
    assert.deepEqual(scores, [0, '0', 28, '28/30', '-', '-', '-', '   ']);
});

test('the report says the diagnoses cannot be read instead of reporting none', async () => {
    const { LOCKED_DATA_PLACEHOLDER } = await import('./locked-field-guard');
    const { UNREADABLE_LIST_SUMMARY } = await import('./encrypted-list');
    const unreadable = await renderReport({ firstName: 'Synthetic', lastName: 'Locked', diagnoses: LOCKED_DATA_PLACEHOLDER }, [], [], [], []);
    assert.ok(unreadable.texts.includes(UNREADABLE_LIST_SUMMARY.diagnoses));
    assert.ok(!unreadable.texts.includes('Nessuna diagnosi ICD presente.'));
    assert.ok(!unreadable.autoTableCalls.some(call => call.head[0].includes('Sistema')));
    const empty = await renderReport({ firstName: 'Synthetic', lastName: 'Empty' }, [], [], [], []);
    assert.ok(empty.texts.includes('Nessuna diagnosi ICD presente.'));
});
