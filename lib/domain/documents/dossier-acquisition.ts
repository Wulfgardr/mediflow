import { z } from 'zod';
import { cdaIdentityBlock, withCdaTaxCodes } from './dossier-cda-identity';
import { cdaDossierFacts, cdaFactIsSupported, dossierCdaReferences } from './dossier-cda-facts';
import { collectDossierPatientNames, collectDossierTaxCodes, splitDossierUnits, type DossierHostExtraction } from './dossier-import';
import { dossierCdaSchema, cdaForDossier, cdaPassageId } from './pdf-cda-source';
import { readDossierStepBounds, readDossierStepMap, type DossierStepMap } from './dossier-step-map';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';

export const dossierAcquisitionReasons = [
    'admitted_document', 'origin_uncertain', 'excluded_origin', 'multiple_subjects', 'identity_unverified',
    'identity_duplicate', 'identity_mismatch', 'profile_unqualified', 'not_definitive', 'map_unavailable', 'passage_missing',
    'date_unverified', 'source_values_conflict', 'missing_subject', 'missing_nre', 'missing_date', 'missing_kind', 'missing_description', 'missing_quantity',
    'missing_code', 'model_only', 'conflicting_record', 'comparison_unreadable', 'comparison_changed', 'source_changed',
    'session_changed', 'same_record', 'record_created', 'record_withdrawn', 'record_modified', 'write_failed',
] as const;

const digest = z.string().regex(/^[a-f0-9]{64}$/u);
const position = z.strictObject({
    page: z.int().positive(),
    stepId: z.string().max(512),
    bounds: z.strictObject({ x: z.number(), y: z.number(), width: z.number(), height: z.number() }).refine(readDossierStepBounds),
    field: z.enum(['title', 'text', 'date', 'subject', 'nre', 'kind', 'description', 'quantity', 'code']),
});
const profile = z.enum(['cda2-document-v1', 'prescription-reminder-v1']);
export const acquisitionSourceSchema = z.strictObject({
    profile,
    readerProfile: z.string().regex(/^[a-z0-9][a-z0-9._-]{0,62}:v[1-9][0-9]{0,3}$/u).optional(),
    sourceSha256: digest,
    passages: z.array(position).max(64),
    xml: z.strictObject({ attachmentSha256: digest, path: z.string().max(2048), datePath: z.string().max(2048) }).optional(),
});
export const dossierAcquisitionItemSchema = z.strictObject({
    itemId: z.string().min(1).max(128),
    status: z.enum(['acquired', 'review', 'already_present', 'excluded', 'withdrawn', 'withdrawal_blocked']),
    reason: z.enum(dossierAcquisitionReasons),
    source: acquisitionSourceSchema.optional(),
    recordId: z.string().min(1).max(128).optional(),
    version: z.int().positive().optional(),
});
export const dossierAcquisitionReceiptSchema = z.strictObject({
    patientId: z.string().min(1).max(128),
    attachmentId: z.string().min(1).max(128),
    sourceSha256: digest,
    revision: z.int().nonnegative(),
    items: z.array(dossierAcquisitionItemSchema).max(128),
});

export type DossierAcquisitionSource = z.infer<typeof acquisitionSourceSchema>;
export type DossierAcquisitionItem = z.infer<typeof dossierAcquisitionItemSchema>;
export type DossierAcquisitionReceipt = z.infer<typeof dossierAcquisitionReceiptSchema>;
export type DossierAcquisitionReason = DossierAcquisitionItem['reason'];
export type AcquiredPrescription = Readonly<{
    nre: string; subject: string; date: string; kind: 'prescribed_medication' | 'requested_service';
    description: string; quantity: number; code: string;
}>;

export type DossierAcquisitionCandidate = Readonly<{
    itemId: string;
    source: DossierAcquisitionSource;
    role: 'cda_document' | 'prescribed_medication' | 'requested_service';
    title: string;
    text: string;
    date: string;
    prescription?: AcquiredPrescription;
}>;
export type DossierAcquisitionDecision = Readonly<{
    candidates: readonly DossierAcquisitionCandidate[];
    items: readonly DossierAcquisitionItem[];
}>;
export type AcquisitionPatient = { id: string; taxCode: string; firstName: string; lastName: string; birthDate?: string };

export const dossierReview = (reason: DossierAcquisitionReason, itemId = 'document', source?: DossierAcquisitionSource): DossierAcquisitionItem =>
    ({ itemId, status: 'review', reason, ...(source ? { source } : {}) });

export function verifyAcquisitionSubject(taxCode: string, patients: readonly AcquisitionPatient[], patientId: string): DossierAcquisitionReason | undefined {
    const code = taxCode.trim().toUpperCase();
    if (!isValidItalianTaxCodeChecksum(code)) return 'identity_unverified';
    const matches = patients.filter(patient => patient.taxCode.trim().toUpperCase() === code);
    if (matches.length > 1) return 'identity_duplicate';
    if (matches.length !== 1 || matches[0].id !== patientId) return 'identity_mismatch';
}

export function nativeAcquisitionMap(raw: unknown, sha256: string): Extract<DossierStepMap, { kind: 'paged' }> | undefined {
    const map = readDossierStepMap(raw, sha256);
    if (map?.kind !== 'paged' || map.coverage || map.pages.some(page => page.status !== 'located'
        || page.coverage || page.steps.some(step => step.id.includes(':ocr:')))) return undefined;
    return map;
}

export function decideCdaAcquisition(input: {
    extraction: DossierHostExtraction; sha256: string; fileName: string; patients: readonly AcquisitionPatient[]; patientId: string;
}): DossierAcquisitionDecision | undefined {
    const { extraction, sha256, fileName, patients, patientId } = input;
    if (!extraction.cda) return undefined;
    const review = (reason: DossierAcquisitionReason) => ({ candidates: [], items: [dossierReview(reason)] });
    const parsed = dossierCdaSchema.safeParse(extraction.cda);
    const text = extraction.status === 'extracted' ? extraction.markdown : null;
    const cda = parsed.success ? cdaForDossier(parsed.data, sha256, fileName, text) : undefined;
    if (cda?.status !== 'structured') return review(cda?.reason === 'draft' ? 'not_definitive'
        : cda?.reason === 'ambiguous_identity' ? 'multiple_subjects' : 'profile_unqualified');
    if (!cda.completion) return review('not_definitive');
    const printedCodes = text ? collectDossierTaxCodes(text) : [];
    const taxCodes = withCdaTaxCodes(cda, printedCodes);
    const codes = [...new Set(withCdaTaxCodes(cda, []).map(item => item.value))];
    if (codes.length > 1) return review('multiple_subjects');
    const identity = verifyAcquisitionSubject(codes[0] ?? '', patients, patientId);
    if (identity) return review(identity);
    if (taxCodes.some(code => code.role === 'unknown_cf' && code.value !== codes[0])
        || cdaIdentityBlock([{ cda, taxCodes, patientNames: text ? collectDossierPatientNames(text) : [] }], patients, patientId)) {
        return review('identity_mismatch');
    }
    const map = nativeAcquisitionMap(extraction.stepMap, sha256);
    if (!map || !text || cda.coverage) return review('map_unavailable');
    const { units } = splitDossierUnits(text, map.pages.length);
    const references = dossierCdaReferences(cda, map);
    const facts = cdaDossierFacts(cda, map, text, units, []);
    const candidates: DossierAcquisitionCandidate[] = [];
    const items: DossierAcquisitionItem[] = [];
    for (const [index, section] of cda.sections.entries()) {
        const itemId = `section-${index + 1}`;
        const sectionId = cdaPassageId(cda, section);
        const fact = facts.find(item => item.cdaEvidence?.sectionId === sectionId);
        const evidence = fact?.cdaEvidence;
        const day = evidence?.documentDate;
        const titles = map.pages.flatMap(({ page, steps }) => steps.flatMap(({ id, text, bounds }) =>
            text.trim() === section.title && bounds ? [{ page, stepId: id, bounds, field: 'title' as const }] : []));
        const source: DossierAcquisitionSource = { profile: 'cda2-document-v1', sourceSha256: sha256,
            passages: [...titles,
                ...(evidence ? [evidence, ...evidence.additionalSteps ?? []].map(({ stepId, bounds }) =>
                    ({ page: evidence.page, stepId, bounds, field: 'text' as const })) : []),
                ...(day ? [{ page: day.pdf.page, stepId: day.pdf.stepId, bounds: day.pdf.bounds, field: 'date' as const }] : [])],
            xml: { attachmentSha256: cda.attachmentSha256, path: section.path, datePath: cda.documentDate?.path ?? '' },
        };
        if (!fact || !evidence || !section.title || titles.length !== 1 || titles[0].page !== evidence.page
            || !cdaFactIsSupported(fact, cda, text, units, references.sections, references.documentDate)) {
            items.push(dossierReview('passage_missing', itemId, source));
        } else if (!day) {
            items.push(dossierReview('date_unverified', itemId, source));
        } else {
            candidates.push({ itemId, source, role: 'cda_document', title: fact.values.title, text: fact.values.text, date: day.xml.day });
        }
    }
    return { candidates, items };
}
