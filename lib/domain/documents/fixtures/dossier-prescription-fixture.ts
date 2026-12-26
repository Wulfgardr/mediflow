import { demoIdentifier, expandDemoIdentifiers } from '../../../fixtures/demo-identifiers.mjs';
import { PDFDocument, StandardFonts, type PDFFont } from 'pdf-lib';
import type { DossierPrescriptionProfile } from '../dossier-prescription';

export interface PrescriptionPrint {
    text: string;
    x: number;
    y: number;
    size?: number;
    font?: StandardFonts;
}

export const SYNTHETIC_SUBJECT = demoIdentifier(7);
export const SYNTHETIC_PRESCRIBER = demoIdentifier(11);
export const SYNTHETIC_NRE = expandDemoIdentifiers('NRE_TEST_000012');
export const SYNTHETIC_DATE = '03/04/2025';

export const typedPrescriptionProfile: DossierPrescriptionProfile = {
    id: 'test-typed-prescription:v2',
    anchors: [
        { text: 'Schema di prova', box: [0.09, 0.06, 0.4, 0.1] },
        { text: 'Assistito', box: [0.09, 0.18, 0.26, 0.22] },
        { text: 'Voci', box: [0.09, 0.31, 0.4, 0.35] },
        { text: 'Quantità', box: [0.73, 0.31, 0.88, 0.35] },
    ],
    subject: [0.27, 0.18, 0.49, 0.22],
    nre: [0.48, 0.055, 0.96, 0.14],
    nreParts: [
        { prefix: [0.49, 0.06, 0.59, 0.09], serial: [0.74, 0.06, 0.94, 0.09] },
        { prefix: [0.49, 0.10, 0.59, 0.13], serial: [0.74, 0.10, 0.94, 0.13] },
    ],
    fieldDelimiters: { subject: 'asterisks', nre: 'asterisks' },
    date: [0.49, 0.58, 0.94, 0.67],
    dateLabel: { text: 'Giorno di emissione', box: [0.24, 0.59, 0.46, 0.62] },
    prescriber: [0.49, 0.73, 0.94, 0.76],
    bareCode: { position: 'prefix', formats: ['service_local'] },
    regionalCode: { format: 'service_local' },
    table: { description: [0.09, 0.35, 0.71, 0.53], quantity: [0.73, 0.35, 0.88, 0.53] },
};

export function typedPrescriptionSheet(role: 'medication' | 'service'): PrescriptionPrint[] {
    return [
        { text: 'Schema di prova', x: 0.12, y: 0.079 },
        { text: `*${SYNTHETIC_NRE.slice(0, 5)}*`, x: 0.50, y: 0.079 },
        { text: `*${SYNTHETIC_NRE.slice(5)}*`, x: 0.79, y: 0.079 },
        { text: 'Assistito', x: 0.12, y: 0.204 },
        { text: `*${SYNTHETIC_SUBJECT}*`, x: 0.31, y: 0.204 },
        { text: 'Voci', x: 0.12, y: 0.335 },
        { text: 'Quantità', x: 0.75, y: 0.335 },
        { text: role === 'medication' ? 'Prodotto Alfa [AIC: 000000011] soluzione di prova'
            : 'EX-52 (RG-71) Prestazione Alfa', x: 0.12, y: 0.41 },
        { text: '2', x: 0.75, y: 0.41 },
        { text: 'Giorno di emissione', x: 0.28, y: 0.609 },
        { text: SYNTHETIC_DATE, x: 0.52, y: 0.609 },
        { text: 'Prossimo incontro - riferimento', x: 0.43, y: 0.635 },
        { text: '08/09/2025', x: 0.73, y: 0.635 },
        { text: SYNTHETIC_PRESCRIBER, x: 0.52, y: 0.749 },
    ].map((line) => ({ ...line, size: 9, font: StandardFonts.Courier }));
}

export function prescriptionSheet(
    role: 'medication' | 'service',
    options: { subject?: string; physician?: string; date?: string; quantity?: string; duplicate?: boolean } = {},
): PrescriptionPrint[] {
    const { subject = SYNTHETIC_SUBJECT, physician = SYNTHETIC_PRESCRIBER, date = SYNTHETIC_DATE, quantity = '2', duplicate } = options;
    const descriptions = role === 'medication' ? ['Prodotto fittizio Alfa', 'Prodotto fittizio Beta'] : ['Prestazione fittizia Alfa', 'Prestazione fittizia Beta'];
    const codes = role === 'medication' ? ['AIC: 000000011', 'AIC: 000000022'] : ['Codice prestazione: 99.99.A', 'Codice prestazione: 99.99.B'];
    return [
        { text: 'SERVIZIO SANITARIO NAZIONALE', x: 0.116, y: 0.195 },
        { text: SYNTHETIC_NRE, x: 0.59, y: 0.205 },
        { text: 'DATI DELL’ASSISTITO', x: 0.116, y: 0.226 },
        { text: 'Codice Fiscale', x: 0.116, y: 0.254 },
        { text: subject, x: 0.331, y: 0.254 },
        { text: 'PRESCRIZIONE', x: 0.116, y: 0.455 },
        { text: 'Descrizione', x: 0.116, y: 0.482 },
        { text: 'Quantità', x: 0.382, y: 0.482 },
        { text: descriptions[0], x: 0.116, y: 0.492, size: 3.2 },
        { text: codes[0], x: 0.116, y: 0.497, size: 3.2 },
        { text: quantity, x: 0.382, y: 0.497, size: 5 },
        { text: `${descriptions[duplicate ? 0 : 1]} ${codes[duplicate ? 0 : 1]}`, x: 0.116, y: 0.509, size: 5 },
        { text: duplicate ? quantity : '1', x: 0.382, y: 0.509, size: 5 },
        { text: 'Nota AIFA', x: 0.466, y: 0.482 },
        { text: 'Numero confezioni / Prestazioni', x: 0.116, y: 0.548 },
        { text: 'Data', x: 0.49, y: 0.777 },
        { text: date, x: 0.543, y: 0.777 },
        { text: 'Codice Fiscale del medico', x: 0.356, y: 0.79 },
        { text: physician, x: 0.543, y: 0.79 },
    ].filter(({ text }) => Boolean(text));
}

export async function syntheticPrescriptionPdf(pages: readonly (readonly PrescriptionPrint[])[]): Promise<Uint8Array> {
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const fonts = new Map<StandardFonts, PDFFont>();
    for (const lines of pages) {
        const width = 595;
        const height = 842;
        const page = pdf.addPage([width, height]);
        for (const { text, x, y, size = 7, font } of lines) {
            if (font && !fonts.has(font)) fonts.set(font, await pdf.embedFont(font));
            page.drawText(text, { x: x * width, y: (1 - y) * height, size, ...(font ? { font: fonts.get(font) } : {}) });
        }
    }
    return pdf.save();
}
