import { db, captureAttachmentWritePrecondition, type Checkup } from '@/lib/db';
import { v4 as uuidv4 } from 'uuid';


// --- Data Pools & Configuration ---

const FIRST_NAMES_MALE = [
    "Marco", "Luca", "Giuseppe", "Giovanni", "Francesco", "Alessandro", "Andrea", "Matteo",
    "Lorenzo", "Davide", "Simone", "Federico", "Stefano", "Riccardo", "Fabio", "Paolo",
    "Antonio", "Roberto", "Massimo", "Michele", "Nicola", "Daniele", "Emanuele", "Filippo",
    "Alberto", "Enrico", "Claudio", "Cristian", "Vincenzo", "Salvatore", "Mario", "Luigi", "Pietro"
];

const FIRST_NAMES_FEMALE = [
    "Maria", "Giulia", "Francesca", "Sara", "Laura", "Chiara", "Valentina", "Anna",
    "Alessia", "Martina", "Elisa", "Federica", "Silvia", "Elena", "Roberta", "Paola",
    "Monica", "Claudia", "Lucia", "Teresa", "Angela", "Carla", "Rosa", "Giovanna",
    "Antonella", "Daniela", "Simona", "Cristina", "Marta", "Patrizia", "Sofia", "Giorgia"
];

const LAST_NAMES = [
    "Rossi", "Russo", "Ferrari", "Esposito", "Bianchi", "Romano", "Colombo", "Ricci",
    "Marino", "Greco", "Bruno", "Gallo", "Conti", "De Luca", "Mancini", "Costa",
    "Giordano", "Rizzo", "Lombardi", "Moretti", "Barbieri", "Fontana", "Santoro", "Mariani",
    "Rinaldi", "Caruso", "Ferrara", "Galli", "Martini", "Leone", "Longo", "Gentile",
    "Martinelli", "Vitale", "Lombardo", "Serra", "Coppola", "De Santis", "D'Angelo", "Marchetti"
];

const CITIES = [
    "Milano", "Roma", "Napoli", "Torino", "Palermo", "Genova", "Bologna", "Firenze",
    "Bari", "Catania", "Venezia", "Verona", "Messina", "Padova", "Trieste", "Brescia"
];

const STREETS = [
    "Via Roma", "Via Milano", "Via Garibaldi", "Via Mazzini", "Via Dante", "Via Verdi",
    "Corso Italia", "Viale Europa", "Via Nazionale", "Piazza della Repubblica"
];

// Complex Condition Profiles (ICD-11 Ecosystem)
// Each profile defines related drugs, symptoms, and potential checkups
interface ConditionProfile {
    code: string; // ICD-11 Code
    title: string;
    drugs: Array<{ name: string; dosage: string; category: string }>;
    symptoms: string[];
    checkupTypes: Checkup['type'][]; // e.g., 'blood_pressure', 'weight', 'glycemia'
}

const CONDITIONS: ConditionProfile[] = [
    {
        code: "5A11",
        title: "Diabete mellito di tipo 2",
        drugs: [
            { name: "Metformina 500mg", dosage: "1 cpr x 3/die", category: "diabete" },
            { name: "Metformina 850mg", dosage: "1 cpr x 2/die", category: "diabete" },
            { name: "Gliclazide 30mg", dosage: "1 cpr colazione", category: "diabete" }
        ],
        symptoms: ["polidipsia", "poliuria", "astenia", "parestesie"],
        checkupTypes: ["glycemia", "weight"]
    },
    {
        code: "BA00",
        title: "Ipertensione essenziale",
        drugs: [
            { name: "Ramipril 5mg", dosage: "1 cpr/die", category: "ipertensione" },
            { name: "Amlodipina 5mg", dosage: "1 cpr/die", category: "ipertensione" },
            { name: "Bisoprololo 2.5mg", dosage: "1 cpr/die", category: "cardiaco" },
            { name: "Furosemide 25mg", dosage: "1 cpr mattino", category: "diuretico" }
        ],
        symptoms: ["cefalea nucale", "vertigini", "ronzii auricolari"],
        checkupTypes: ["blood_pressure"]
    },
    {
        code: "CA40",
        title: "Insufficienza cardiaca",
        drugs: [
            { name: "Bisoprololo 1.25mg", dosage: "1 cpr/die", category: "cardiaco" },
            { name: "Furosemide 25mg", dosage: "1 cpr x 2/die", category: "diuretico" },
            { name: "Spironolattone 25mg", dosage: "1 cpr/die", category: "diuretico" }
        ],
        symptoms: ["dispnea da sforzo", "edemi declivi", "astenia", "ortopnea"],
        checkupTypes: ["blood_pressure", "weight", "sp02"]
    },
    {
        code: "DB90",
        title: "Broncopneumopatia cronica ostruttiva (BPCO)",
        drugs: [
            { name: "Salbutamolo spray", dosage: "al bisogno", category: "respiratorio" },
            { name: "Tiotropio inalatore", dosage: "1 puff/die", category: "respiratorio" }
        ],
        symptoms: ["tosse produttiva", "dispnea", "respiro sibilante"],
        checkupTypes: ["sp02"]
    },
    {
        code: "MA14",
        title: "Artrosi polidistrettuale",
        drugs: [
            { name: "Paracetamolo 1000mg", dosage: "1 cpr al bisogno", category: "dolore" },
            { name: "Ibuprofene 600mg", dosage: "1 cpr a stomaco pieno", category: "dolore" }
        ],
        symptoms: ["dolore articolare", "rigidità mattutina", "limitazione funzionale"],
        checkupTypes: ["adl", "pain"]
    }
];

// --- Utility Functions ---

function randomFrom<T>(arr: T[]): T {
    return arr[Math.floor(Math.random() * arr.length)];
}

function randomInt(min: number, max: number): number {
    return Math.floor(Math.random() * (max - min + 1)) + min;
}

function randomDate(start: Date, end: Date): Date {
    return new Date(start.getTime() + Math.random() * (end.getTime() - start.getTime()));
}

const TEST_TAX_CODE = /^TEST-[0-9]{5}-[0-9A-F]{5}$/;

function generateTaxCode(): string {
    const hex = '0123456789ABCDEF';
    // Use timestamp + random for uniqueness
    let code = 'TEST-' + Date.now().toString().slice(-5) + '-';
    for (let i = 0; i < 5; i++) code += randomFrom(hex.split(''));
    if (!TEST_TAX_CODE.test(code)) throw new Error('Codice di prova fuori formato.');
    return code;
}

// --- Generators ---

async function generatePDF(type: string, patientName: string, date: Date): Promise<Blob> {
    const { PageSizes, PDFDocument, StandardFonts, rgb } = await import('pdf-lib');
    const pdf = await PDFDocument.create();
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const page = pdf.addPage(PageSizes.A4);
    const mm = 72 / 25.4;
    const pageHeight = page.getHeight();
    const black = rgb(0, 0, 0);
    const gray = rgb(100 / 255, 100 / 255, 100 / 255);
    let size = 12;
    let color = black;
    const text = (value: string, x: number, y: number) => page.drawText(value, { x: x * mm, y: pageHeight - y * mm, size, font, color });
    const line = (y: number, thickness: number) => page.drawLine({ start: { x: 20 * mm, y: pageHeight - y * mm }, end: { x: 190 * mm, y: pageHeight - y * mm }, thickness: thickness * mm, color: black });

    const dateStr = date.toLocaleDateString('it-IT');

    size = 22;
    color = rgb(40 / 255, 40 / 255, 100 / 255);
    text("Struttura Sanitaria Sintetica", 20, 20);

    size = 12;
    color = gray;
    text("Dipartimento di Medicina Generale", 20, 28);

    line(35, 0.5);

    size = 14;
    color = black;
    text(`REFERTO: ${type.toUpperCase()}`, 20, 50);

    size = 11;
    text(`Paziente: ${patientName}`, 20, 60);
    text(`Data Esame: ${dateStr}`, 20, 66);
    text(`ID Referto: REF-${randomInt(10000, 99999)}`, 140, 60);

    text("Quesito Clinico:", 20, 80);
    if (type === 'Esami Ematici') {
        text("Controllo routine patologia cronica.", 60, 80);

        size = 10;
        let y = 100;
        text("ESAME", 20, y); text("RISULTATO", 80, y); text("UNITÀ", 120, y); text("RIFERIMENTO", 150, y);
        y += 5;
        line(y, 0.5);
        y += 10;

        const labs = [
            { name: "Glucosio", val: randomInt(70, 140), max: 100, u: "mg/dL" },
            { name: "Creatinina", val: (Math.random() * 0.8 + 0.6).toFixed(2), max: 1.2, u: "mg/dL" },
            { name: "Colesterolo Tot", val: randomInt(150, 240), max: 200, u: "mg/dL" },
            { name: "Emoglobina", val: (Math.random() * 4 + 11).toFixed(1), max: 13.5, u: "g/dL" },
            { name: "Globuli Bianchi", val: (Math.random() * 5 + 4).toFixed(1), max: 10, u: "x10^9/L" }
        ];

        labs.forEach((lab) => {
            const isHigh = Number(lab.val) > lab.max;
            color = isHigh ? rgb(200 / 255, 0, 0) : black;
            text(lab.name, 20, y);
            text(`${lab.val} ${isHigh ? '*' : ''}`, 80, y);
            color = black;
            text(lab.u, 120, y);
            text(`< ${lab.max}`, 150, y);
            y += 8;
        });

        text("Conclusioni: Parametri sostanzialmente nella norma, salvo evidenziati.", 20, y + 20);
    } else if (type === 'Visita Specialistica') {
        text("Valutazione internistica.", 60, 80);
        text("Anamnesi:", 20, 100);
        text("Paziente in buone condizioni generali. Riferisce lieve astenia.", 20, 106);
        text("Esame Obiettivo:", 20, 120);
        text("Torace: MV fisiologico. Cuore: toni ritmici, pause libere.", 20, 126);
        text("Addome: trattabile, non dolente. Arti inf: no edemi.", 20, 132);
        text("Conclusioni:", 20, 145);
        text("Si consiglia prosecuzione terapia in atto.", 20, 151);
    }

    line(260, 0.5);
    size = 8;
    color = gray;
    text(`Generato da MediFlow Data Seeder il ${new Date().toLocaleDateString()}`, 20, 270);
    text("Documento firmato digitalmente", 150, 270);

    return new Blob([new Uint8Array(await pdf.save())], { type: 'application/pdf' });
}

// --- Main Seeder Options ---

export interface SeedOptions {
    patientCount: number;
    includeEntries: boolean;
    includeTherapies: boolean;
    includeConditions: boolean;
    onProgress?: (current: number, total: number) => void;
}

export interface SeederOutcome {
    operation: 'seed' | 'cleanup';
    confirmedPatients: number;
    completedPatients: number;
    confirmedRelatedRecords: number;
}

// Counts only acknowledged writes. A failed response may hide a committed write.
export class SeederIncompleteError extends Error {
    readonly outcome: Readonly<SeederOutcome>;

    constructor(outcome: SeederOutcome, cause: unknown) {
        const description = outcome.operation === 'seed'
            ? `Generazione non completata. Salvataggi confermati: ${outcome.confirmedPatients} pazienti, ${outcome.confirmedRelatedRecords} dati collegati. Pazienti con generazione completata: ${outcome.completedPatients}. I dati già salvati restano presenti.`
            : `Eliminazione non completata. Eliminazioni confermate: ${outcome.confirmedPatients} pazienti e ${outcome.confirmedRelatedRecords} dati collegati. Altri dati potrebbero essere già stati eliminati.`;
        super(`${description} L’ultima operazione potrebbe essere stata applicata senza conferma. Ricarica l’elenco prima di decidere come proseguire.`, { cause });
        this.name = 'SeederIncompleteError';
        this.outcome = { ...outcome };
    }
}

export async function seedDatabase(options: SeedOptions): Promise<{ count: number; outcome: SeederOutcome }> {
    const { patientCount, includeEntries, includeTherapies, includeConditions, onProgress } = options;
    console.log(`🚀 Starting ecosystem seeding for ${patientCount} patients...`);

    const outcome: SeederOutcome = { operation: 'seed', confirmedPatients: 0, completedPatients: 0, confirmedRelatedRecords: 0 };
    for (let i = 0; i < patientCount; i++) {
        try {
            // 1. Basic Patient Info
            const isFemale = Math.random() > 0.5;
            const firstName = randomFrom(isFemale ? FIRST_NAMES_FEMALE : FIRST_NAMES_MALE);
            const lastName = randomFrom(LAST_NAMES);

            // Age bias towards elderly for realistic medical data (60-95)
            // small chance of younger
            const age = Math.random() > 0.1 ? randomInt(65, 95) : randomInt(30, 60);
            const birthDate = new Date();
            birthDate.setFullYear(birthDate.getFullYear() - age);
            birthDate.setMonth(randomInt(0, 11));
            birthDate.setDate(randomInt(1, 28));

            const patientId = uuidv4();

            // 2. Assign Conditions (Ecosystem)
            // 30% healthy, 70% with 1-3 chronic conditions
            const activeConditions: ConditionProfile[] = [];
            if (includeConditions && Math.random() > 0.3) {
                const numConds = randomInt(1, 3);
                const shuffled = [...CONDITIONS].sort(() => 0.5 - Math.random());
                activeConditions.push(...shuffled.slice(0, numConds));
            }

            const conditionNotes = activeConditions.map(c => `[${c.code}] ${c.title}`).join('\n');
            const baseNotes = `Anamnesi: Paziente di anni ${age}. ${activeConditions.length > 0 ? 'Polipatologico.' : 'In buona salute apparente.'}`;

            console.log(`Seeder: Generating patient ${i + 1}/${patientCount} - ${firstName} ${lastName}`);

            try {
                await db.patients.add({
                    id: patientId,
                    firstName,
                    lastName,
                    taxCode: generateTaxCode(),
                    birthDate,
                    address: `${randomFrom(STREETS)} ${randomInt(1, 200)}, ${randomFrom(CITIES)}`,
                    phone: '3' + randomInt(10, 99) + randomInt(1000000, 9999999),
                    isAdi: age > 80 && Math.random() > 0.5,
                    notes: `${baseNotes}\n\n${conditionNotes}`,
                    updatedAt: new Date(),
                    createdAt: new Date()
                });
                outcome.confirmedPatients++;
            } catch (addError) {
                console.error(`Failed to add patient ${patientId} (${firstName} ${lastName}):`, addError);
                throw new Error(`Failed to insert patient ${firstName} ${lastName}: ${addError}`);
            }

            // 3. Generate Therapies based on Conditions
            if (includeTherapies) {
                for (const cond of activeConditions) {
                    for (const drug of cond.drugs) {
                        // 80% chance to be taking the drug
                        if (Math.random() > 0.2) {
                            await db.therapies.add({
                                id: uuidv4(),
                                patientId,
                                drugName: drug.name,
                                dosage: drug.dosage,
                                motivation: cond.title,
                                status: 'active',
                                startDate: randomDate(new Date(2023, 0, 1), new Date()),
                                createdAt: new Date()
                            });
                            outcome.confirmedRelatedRecords++;
                        }
                    }
                }
            }

            // 4. Generate Clinical Entries (Diary) & PDFs
            if (includeEntries) {
                const entryCount = randomInt(5, 15); // Rich history
                for (let j = 0; j < entryCount; j++) {
                    const date = randomDate(new Date(2025, 0, 1), new Date());
                    const type = randomFrom(['visit', 'phone', 'exam', 'note', 'scale'] as const);
                    const entryId = uuidv4();

                    let title = "";
                    let content = "";

                    if (type === 'visit') {
                        title = "Visita di Controllo";
                        content = "Paziente valutato in ambulatorio. Parametri vitali stabili.";
                        if (activeConditions.length > 0) {
                            const cond = randomFrom(activeConditions);
                            content += ` Controllo per ${cond.title}. Sintomi riferiti: ${randomFrom(cond.symptoms)}.`;
                        }
                    } else if (type === 'phone') {
                        title = "Contatto Telefonico";
                        content = "Colloquio con paziente/caregiver per aggiornamento terapia.";
                    } else if (type === 'note') {
                        title = "Nota Clinica";
                        content = "Osservazione clinica. Parametri stabili, il paziente riferisce benessere generale.";
                    } else if (type === 'exam') {
                        title = "Esami Strumentali";
                        content = "Visionati referti esami recenti.";

                        // Generate PDF Attachment
                        const pdfBlob = await generatePDF(Math.random() > 0.5 ? 'Esami Ematici' : 'Visita Specialistica', `${firstName} ${lastName}`, date);

                        // Convert Blob to Base64 for storage
                        const reader = new FileReader();
                        const base64data = await new Promise<string>((resolve) => {
                            reader.onloadend = () => resolve(reader.result as string);
                            reader.readAsDataURL(pdfBlob);
                        });

                        const attachmentId = uuidv4();

                        await db.attachments.add({
                            id: attachmentId,
                            patientId,
                            name: `Referto_${date.toLocaleDateString().replace(/\//g, '-')}.pdf`,
                            path: "generated_via_seeder.pdf",
                            type: 'application/pdf',
                            size: pdfBlob.size,
                            data: base64data,
                            createdAt: date
                        });
                        outcome.confirmedRelatedRecords++;
                        content += ` [Allegato generato: Referto PDF]`;
                    } else if (type === 'scale') {
                        title = "Valutazione Multidimensionale";
                        content = "Somministrazione scale di valutazione.";

                        // Add checkup data
                        const scaleType = randomFrom(['adl', 'iadl', 'tinetti'] as const);
                        let score = 0, max = 0;
                        if (scaleType === 'adl') { score = randomInt(2, 6); max = 6; }
                        if (scaleType === 'iadl') { score = randomInt(3, 8); max = 8; }
                        if (scaleType === 'tinetti') { score = randomInt(10, 28); max = 28; }

                        content += ` Scala ${scaleType.toUpperCase()}: ${score}/${max}.`;

                        await db.checkups.add({
                            id: uuidv4(),
                            patientId,
                            date,
                            type: scaleType,
                            title: `Valutazione ${scaleType.toUpperCase()}`,
                            value: score,
                            maxValue: max,
                            notes: "Valutazione periodica",
                            createdAt: date
                        });
                        outcome.confirmedRelatedRecords++;
                    }

                    await db.entries.add({
                        id: entryId,
                        patientId,
                        type,
                        date,
                        title,
                        content,
                        createdAt: new Date(),
                        updatedAt: new Date()
                    });
                    outcome.confirmedRelatedRecords++;
                }
            }
        } catch (innerError) {
            console.error(`Seeder: Error generating patient ${i}`, innerError);
            throw new SeederIncompleteError(outcome, innerError);
        }

        outcome.completedPatients++;
        if (onProgress) onProgress(i + 1, patientCount);

        // Anti-overload delay
        await new Promise(r => setTimeout(r, 100));
    }

    console.log(`✅ Ecosystem seeding complete.`);
    return { count: outcome.completedPatients, outcome };
}

// --- Nuke Function ---

export async function nukeTestData(full: boolean = false): Promise<{ mode: 'full' } | { mode: 'test'; deleted: number }> {
    const outcome: SeederOutcome = { operation: 'cleanup', confirmedPatients: 0, completedPatients: 0, confirmedRelatedRecords: 0 };
    try {
        if (full) {
            // Bulk reset confirms completion, not a number of deleted records.
            await db.entries.clear();
            await db.therapies.clear();
            await db.checkups.clear();
            await db.attachments.clear();
            await db.patients.clear();
            await db.conversations.clear();
            await db.messages.clear();
        } else {
            const allPatients = await db.patients.toArray({ rejectAuthUnavailable: true });
            const testPatients = allPatients.filter(p => TEST_TAX_CODE.test(p.taxCode ?? ''));
            const testPatientIds = new Set(testPatients.map(p => p.id));

            if (testPatientIds.size > 0) {
                const cleanupTable = async (table: typeof db.entries | typeof db.therapies | typeof db.checkups | typeof db.attachments | typeof db.conversations) => {
                    const items = await table.toArray({ rejectAuthUnavailable: true });
                    for (const item of items) {
                        if (!('patientId' in item) || !testPatientIds.has(item.patientId)) continue;
                        await table.delete(item.id, table === db.attachments
                            ? { attachmentPrecondition: captureAttachmentWritePrecondition(item as Parameters<typeof captureAttachmentWritePrecondition>[0]) }
                            : 'version' in item ? { version: Number(item.version) } : {});
                        outcome.confirmedRelatedRecords++;
                    }
                };

                // Wait for every already-started cleanup before reporting stable counts.
                const results = await Promise.allSettled([
                    cleanupTable(db.entries),
                    cleanupTable(db.therapies),
                    cleanupTable(db.checkups),
                    cleanupTable(db.attachments),
                    cleanupTable(db.conversations),
                ]);
                const failure = results.find(result => result.status === 'rejected');
                if (failure?.status === 'rejected') throw failure.reason;

                for (const p of testPatients) {
                    await db.patients.delete(p.id, { version: p.version });
                    outcome.confirmedPatients++;
                }
            }
        }
    } catch (error) {
        // Bulk reset endpoints do not expose per-record counts; keep its generic warning.
        if (full) throw error;
        throw new SeederIncompleteError(outcome, error);
    }
    return full ? { mode: 'full' } : { mode: 'test', deleted: outcome.confirmedPatients };
}
