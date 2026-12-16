const PAGE: [number, number] = [595.28, 841.89];
const MARGIN = 56;
const SIZE = 11;
const LEADING = 15;

export class TranscriptRangeError extends RangeError {
    readonly start: number;
    readonly end: number;

    constructor(start: number, length: number) {
        super('transcript');
        this.start = start;
        this.end = start + length;
    }
}

/** The reviewed text of a first visit as a PDF source for the document engine that proposes the new sheet. */
export async function firstVisitSource(text: string, day: Date): Promise<File> {
    const { PDFDocument, StandardFonts } = await import('pdf-lib');
    const pdf = await PDFDocument.create({ updateMetadata: false });
    const font = await pdf.embedFont(StandardFonts.Helvetica);
    const letters = new Set(font.getCharacterSet());
    const width = PAGE[0] - MARGIN * 2;
    const transcript = text.replace(/\S+/gu, (original, start: number) => {
        const word = original.normalize('NFC').replaceAll('μ', 'µ');
        if ([...word].some(character => !letters.has(character.codePointAt(0)!)) || font.widthOfTextAtSize(word, SIZE) > width) {
            throw new TranscriptRangeError(start, original.length);
        }
        return word;
    });
    const lines: string[] = [];
    const label = day.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit', year: 'numeric' });
    for (const paragraph of [`Prima visita del ${label}, testo registrato e rivisto dal medico.`, '', ...transcript.replace(/\r\n?/gu, '\n').split('\n')]) {
        let line = '';
        for (const word of paragraph.split(/\s+/u).filter(Boolean)) {
            const next = line ? `${line} ${word}` : word;
            if (line && font.widthOfTextAtSize(next, SIZE) > width) { lines.push(line); line = word; } else line = next;
        }
        lines.push(line);
    }
    const perPage = Math.floor((PAGE[1] - MARGIN * 2) / LEADING);
    for (let start = 0; start < lines.length; start += perPage) {
        const page = pdf.addPage(PAGE);
        lines.slice(start, start + perPage).forEach((line, index) => {
            if (line) page.drawText(line, { x: MARGIN, y: PAGE[1] - MARGIN - SIZE - index * LEADING, size: SIZE, font });
        });
    }
    const bytes = await pdf.save();
    const iso = `${day.getFullYear()}-${String(day.getMonth() + 1).padStart(2, '0')}-${String(day.getDate()).padStart(2, '0')}`;
    return new File([Uint8Array.from(bytes)], `prima-visita-${iso}.pdf`, { type: 'application/pdf' });
}
