import { createHash } from 'node:crypto';
import { runPdfCdaChild } from './anydoc-pdf-child-process-owner';
import { pdfCdaOutcomeSchema, type PdfCdaOutcome } from './pdf-cda-source';

const PDF_HEADER = [0x25, 0x50, 0x44, 0x46, 0x2d];

/** Extract CDA Release 2 evidence from PDF bytes in the local document child. */
export async function extractPdfCda(bytes: Uint8Array): Promise<PdfCdaOutcome> {
    if (!PDF_HEADER.every((byte, index) => byte === bytes[index])) return { status: 'absent' };
    const sourceSha256 = createHash('sha256').update(bytes).digest('hex');
    const result = pdfCdaOutcomeSchema.safeParse(await runPdfCdaChild(bytes));
    if (!result.success || result.data.status === 'structured' && result.data.sourceSha256 !== sourceSha256) {
        return { status: 'abstained', reason: 'unavailable' };
    }
    return result.data;
}
