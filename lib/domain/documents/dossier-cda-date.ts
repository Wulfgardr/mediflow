import { z } from 'zod';
import type { cdaAcquisitionDateRoleSchema } from '../../dossier-acquisition-receipt';
import { explicitDossierDateSpans } from './dossier-explicit-date';
import type { DossierFact } from './dossier-import';
import { readDossierStepBounds, readDossierStepMap } from './dossier-step-map';
import type { CdaPageReference, CdaPdfSteps, DossierCda } from './pdf-cda-source';

const DATE_PATH = '/ClinicalDocument[1]/effectiveTime[1]/@value';
const DIGEST = z.string().regex(/^[a-f0-9]{64}$/u);
const HL7_TS = /^(\d{8})(?:(?:[01]\d|2[0-3])(?:(?:[0-5]\d)(?:(?:[0-5]\d)(?:\.\d{1,4})?)?)?)?(?:[+-](?:(?:0\d|1[0-3])[0-5]\d|1400))?$/u;
const matchesHeaderDay = ({ value, day }: { value: string; day: string }) =>
    HL7_TS.exec(value)?.[0] === value && !day.startsWith('0000') && value.startsWith(day.replaceAll('-', ''));

export const cdaHeaderDateSchema = z.strictObject({
    path: z.literal(DATE_PATH),
    day: z.iso.date(),
    value: z.string(),
}).refine(matchesHeaderDay);

const xmlDateSchema = z.strictObject({
    ...cdaHeaderDateSchema.shape,
    sourceSha256: DIGEST,
    attachmentSha256: DIGEST,
}).refine(matchesHeaderDay);

const VISIBLE_DATE = String.raw`(?<![\p{L}\p{N}/-])(?:\d{4}-\d{2}-\d{2}|\d{1,2}([/.\-])\d{1,2}\1\d{4})(?![\p{L}\p{N}/-]|\.\d)`;
const DATE_OCCURRENCES = new RegExp(VISIBLE_DATE, 'gu');
const DATE_LITERAL = new RegExp(VISIBLE_DATE, 'u');
const DOCUMENT_DATE_LABEL = /\bdata\s+(?:(?:del|della|di)\s+)?(?:documento|referto|emissione|refertazione|creazione)\b/giu;
type NarrativeDateRole = Exclude<z.infer<typeof cdaAcquisitionDateRoleSchema>, 'document_creation'>;
const NARRATIVE_ROLES = new Map<string, NarrativeDateRole>([
    ['referto', 'document_date'], ['refertazione', 'document_date'], ['emissione', 'document_date'], ['documento', 'document_date'],
    ['visita', 'visit'], ['esame', 'exam'], ['dimissione', 'discharge'],
]);
const NARRATIVE_DATE_LABEL = /\bdata\s+(?:(?:del|della|di)\s+)?(?:documento|referto|emissione|refertazione|creazione|nascita|prelievo|visita|esame|prescrizione|dimissione|accettazione|ricovero)\b/iu;
const NARRATIVE_DATE = /(?<!\p{N})\p{N}{1,4}\s*[./-]\s*\p{N}{1,2}\s*[./-]\s*\p{N}{1,4}(?!\p{N})|\b(?:19|20)\d{6}\b|\b\d{1,2}\s+(?:gennaio|febbraio|marzo|aprile|maggio|giugno|luglio|agosto|settembre|ottobre|novembre|dicembre)\b/iu;

function visibleDay(text: string): string {
    if (/^\d{4}-/u.test(text)) return text;
    const [day, month, year] = text.split(/[/.\-]/u);
    return `${year}-${month.padStart(2, '0')}-${day.padStart(2, '0')}`;
}

export const cdaDocumentDateEvidenceSchema = z.strictObject({
    xml: xmlDateSchema,
    pdf: z.strictObject({
        page: z.int().min(1).max(500),
        stepId: z.string().min(1).max(512),
        bounds: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).refine(readDossierStepBounds),
        start: z.int().nonnegative(),
        text: z.string().max(10).refine((value) => DATE_LITERAL.exec(value)?.[0] === value),
    }),
}).refine(({ xml, pdf }) => visibleDay(pdf.text) === xml.day);
export type CdaDocumentDateEvidence = z.infer<typeof cdaDocumentDateEvidenceSchema>;

const locatorId = ({ sourceSha256, attachmentSha256, path }: z.infer<typeof xmlDateSchema>) =>
    `cda2:v1:${sourceSha256}:${attachmentSha256}:${path}`;

export function cdaDocumentDateLocator(cda: DossierCda): string | undefined {
    return cda.status === 'structured' && cda.documentDate ? locatorId({ ...cda, ...cda.documentDate }) : undefined;
}

export function findCdaDocumentDateEvidence(cda: DossierCda | undefined, steps: CdaPdfSteps | undefined): CdaDocumentDateEvidence | undefined {
    if (cda?.status !== 'structured' || !cda.documentDate || cda.coverage === 'partial') return undefined;
    const { documentDate, sourceSha256, attachmentSha256 } = cda;
    const map = readDossierStepMap(steps, sourceSha256);
    if (map?.kind !== 'paged' || map.coverage === 'partial') return undefined;
    let occurrences = 0;
    let labels = 0;
    let proof: CdaDocumentDateEvidence['pdf'] | undefined;
    for (const { page, status, steps } of map.pages) {
        if (status !== 'located') return undefined;
        for (const { id, bounds, text } of steps) {
            const dates = [...text.matchAll(DATE_OCCURRENCES)];
            const documentLabels = [...text.matchAll(DOCUMENT_DATE_LABEL)];
            occurrences += dates.filter(([literal]) => visibleDay(literal) === documentDate.day).length;
            labels += documentLabels.length;
            if (occurrences > 1 || labels > 1) return undefined;
            const [label] = documentLabels;
            const [date] = dates;
            if (label && dates.length === 1 && date && bounds && visibleDay(date[0]) === documentDate.day
                && /^\s*[:.]?\s*$/u.test(text.slice(label.index + label[0].length, date.index))
                && date.index >= label.index + label[0].length) {
                proof = { page, stepId: id, bounds, start: date.index, text: date[0] };
            }
        }
    }
    if (proof && occurrences === 1 && labels === 1) {
        const parsed = cdaDocumentDateEvidenceSchema.safeParse({ xml: { ...documentDate, sourceSha256, attachmentSha256 }, pdf: proof });
        if (parsed.success) return parsed.data;
    }
    return undefined;
}

export function cdaDocumentDateForNarrative(
    evidence: CdaDocumentDateEvidence | undefined, narrative: string,
): CdaDocumentDateEvidence | undefined {
    return narrative.trim() && !NARRATIVE_DATE.test(narrative) && !NARRATIVE_DATE_LABEL.test(narrative) ? evidence : undefined;
}

export function sameCdaDocumentDateEvidence(actual: CdaDocumentDateEvidence | undefined, expected: CdaDocumentDateEvidence | undefined): boolean {
    if (!actual || !expected) return false;
    const { xml, pdf } = actual;
    const { xml: expectedXml, pdf: expectedPdf } = expected;
    return locatorId(xml) === locatorId(expectedXml) && xml.day === expectedXml.day && xml.value === expectedXml.value
        && pdf.page === expectedPdf.page && pdf.stepId === expectedPdf.stepId && pdf.start === expectedPdf.start && pdf.text === expectedPdf.text
        && pdf.bounds.x === expectedPdf.bounds.x && pdf.bounds.y === expectedPdf.bounds.y
        && pdf.bounds.width === expectedPdf.bounds.width && pdf.bounds.height === expectedPdf.bounds.height;
}

export function cdaFactUsesVerifiedDocumentDate(
    fact: Pick<DossierFact, 'kind' | 'origin' | 'values' | 'cdaEvidence'>,
    narrative: string, evidence: CdaDocumentDateEvidence | undefined,
): boolean {
    const expected = cdaDocumentDateForNarrative(evidence, narrative);
    return expected !== undefined && fact.kind === 'document_entry' && fact.origin === 'parser:cda'
        && fact.values.date === expected.xml.day && sameCdaDocumentDateEvidence(fact.cdaEvidence?.documentDate, expected);
}

export function cdaNarrativeDateEvidence(narrative: string, page: CdaPageReference) {
    const text = narrative.normalize('NFC').replace(/\s+/gu, ' ').trim();
    const [label, ...otherLabels] = explicitDossierDateSpans(text);
    const allDates = [...text.matchAll(new RegExp(NARRATIVE_DATE.source, 'giu'))];
    const role = label?.role && NARRATIVE_ROLES.get(label.role);
    if (!role || !label.date || otherLabels.length || allDates.length !== 1) return undefined;
    const [literal] = allDates;
    if (literal.index < label.start || literal.index + literal[0].length !== label.end) return undefined;
    const steps = [{ stepId: page.stepId, bounds: page.bounds, narrativeStart: 0 }, ...page.additionalSteps ?? []];
    const positions = steps.flatMap(({ stepId, bounds, narrativeStart }, index) => {
        const end = steps[index + 1]?.narrativeStart ?? text.length;
        return narrativeStart < label.end && label.start < end ? [{ page: page.page, stepId, bounds }] : [];
    });
    return { day: label.date, role, positions };
}
