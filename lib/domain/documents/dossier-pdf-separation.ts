import 'server-only';

import { PDFDocument } from 'pdf-lib';
import { runAnyDocPdfMaterializationChild, runAnyDocPdfRenderingChild } from './anydoc-pdf-child-process-owner';
import { ANYDOC_PDF_PAGE_RENDERER_DPI, ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES } from './anydoc-pdf-page-renderer';
import { ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES } from './attachment-extraction-projection-protocol';

export async function independentDossierPdfPages(bytes: Uint8Array, pageGroups: readonly (readonly number[])[],
    signal: AbortSignal): Promise<Buffer[] | null> {
    const pageCount = pageGroups.flat().length;
    const materialized = await runAnyDocPdfMaterializationChild(Buffer.from(bytes), pageCount, 'dossier');
    if (signal.aborted || materialized.status !== 'materialized') return null;

    const originals: Buffer[] = [];
    let totalBytes = 0;
    let completed = false;
    try {
        for (const group of pageGroups) {
            const original = await PDFDocument.create({ updateMetadata: false });
            const rendered = await runAnyDocPdfRenderingChild(group.map(page => materialized.pages[page - 1]));
            if (signal.aborted || rendered.status !== 'rendered') return null;
            try {
                for (const raster of rendered.pages) {
                    const image = await original.embedPng(raster.pngBytes);
                    const width = raster.viewportWidth * 72 / ANYDOC_PDF_PAGE_RENDERER_DPI;
                    const height = raster.viewportHeight * 72 / ANYDOC_PDF_PAGE_RENDERER_DPI;
                    original.addPage([width, height]).drawImage(image, { x: 0, y: 0, width, height });
                }
                const pdf = Buffer.from(await original.save({ useObjectStreams: false }));
                originals.push(pdf);
                totalBytes += pdf.byteLength;
                if (totalBytes > ATTACHMENT_EXTRACTION_MAX_SOURCE_BYTES || signal.aborted) return null;
            } finally { rendered.pages.forEach(page => page.pngBytes.fill(0)); }
        }
        completed = true;
        return originals;
    } catch { return null; }
    finally {
        materialized.pages.forEach(page => page.pdfBytes.fill(0));
        if (!completed) originals.forEach(pdf => pdf.fill(0));
    }
}

export function readDossierPdfPartition(value: string): number[][] | null {
    if (value.length > 2000 || !/^\d{1,3}(?:[,;]\d{1,3})+$/u.test(value)) return null;
    const groups = value.split(';').map(group => group.split(',').map(Number));
    const all = groups.flat();
    if (groups.length < 2 || groups.some(group => group.length > ANYDOC_PDF_PAGE_RENDERER_MAX_PAGES
        || group.some((page, index) => index > 0 && page <= group[index - 1]))
        || new Set(all).size !== all.length || all.some(page => page < 1 || page > all.length)) return null;
    return groups;
}
