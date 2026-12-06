import { PDFDocument } from 'pdf-lib';

export interface PrescriptionPrint {
    text: string;
    x: number;
    y: number;
    size?: number;
}

export const SYNTHETIC_SUBJECT = 'RSSMRA80A01F205X';
export const SYNTHETIC_PRESCRIBER = 'RSSMRA85T10A562S';
export const SYNTHETIC_NRE = '000ZZ0000000001';
export const SYNTHETIC_DATE = '03/04/2025';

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
    for (const lines of pages) {
        const width = 595;
        const height = 842;
        const page = pdf.addPage([width, height]);
        for (const { text, x, y, size = 7 } of lines) page.drawText(text, { x: x * width, y: (1 - y) * height, size });
    }
    return pdf.save();
}
