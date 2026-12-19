import {
    type DossierAcquisitionItem, type DossierAcquisitionReason, type DossierAcquisitionSource,
} from '../../dossier-acquisition-receipt';
export * from '../../dossier-acquisition-receipt';
import { cdaIdentityBlock, withCdaTaxCodes } from './dossier-cda-identity';
import { cdaDossierFacts, cdaFactIsSupported, dossierCdaReferences } from './dossier-cda-facts';
import { collectDossierPatientNames, collectDossierTaxCodes, splitDossierUnits, type DossierHostExtraction } from './dossier-import';
import { cdaNarrativeDateEvidence } from './dossier-cda-date';
import { dossierCdaSchema, cdaForDossier, cdaLifecycleReason, cdaPassageId, linkCdaReviewPassages } from './pdf-cda-source';
import { readDossierStepMap, type DossierStepMap } from './dossier-step-map';
import { isValidItalianTaxCodeChecksum } from './document-identity-resolution';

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
    return undefined;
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
    const readableMap = readDossierStepMap(extraction.stepMap, sha256);
    const map = nativeAcquisitionMap(readableMap, sha256);
    const { units } = splitDossierUnits(text ?? '', map?.pages.length ?? null);
    const references = dossierCdaReferences(cda, map);
    const reviewReferences = linkCdaReviewPassages(cda, readableMap);
    const facts = cdaDossierFacts(cda, map, text, units, []);
    const lifecycle = cdaLifecycleReason(cda);
    const candidates: DossierAcquisitionCandidate[] = [];
    const items: DossierAcquisitionItem[] = [];
    for (const [index, section] of cda.sections.entries()) {
        const itemId = `section-${index + 1}`;
        const sectionId = cdaPassageId(cda, section);
        const fact = facts.find(item => item.cdaEvidence?.sectionId === sectionId);
        const evidence = fact?.cdaEvidence;
        const passage = evidence ?? reviewReferences.get(sectionId);
        const header = evidence?.documentDate;
        const narrativeDate = passage && cdaNarrativeDateEvidence(section.narrative, passage);
        const date = header ? { day: header.xml.day, role: 'document_creation' as const, positions: [header.pdf], path: header.xml.path }
            : narrativeDate ? { ...narrativeDate, path: `${section.path}/text[1]` } : undefined;
        const titles = (readableMap?.kind === 'paged' ? readableMap.pages : []).flatMap(({ page, steps }) =>
            steps.flatMap(({ id, text, bounds }) => text.trim() === section.title && bounds
                ? [{ page, stepId: id, bounds, field: 'title' as const }] : []));
        const source: DossierAcquisitionSource = { profile: 'cda2-document-v1', sourceSha256: sha256,
            passages: [...titles.slice(0, 16),
                ...(passage ? [passage, ...passage.additionalSteps ?? []].map(({ stepId, bounds }) =>
                    ({ page: passage.page, stepId, bounds, field: 'text' as const })) : []),
                ...date?.positions.map(({ page, stepId, bounds }) => ({ page, stepId, bounds, field: 'date' as const })) ?? []].slice(0, 64),
            xml: { attachmentSha256: cda.attachmentSha256, path: section.path, ...(date ? { datePath: date.path } : {}) },
            ...(date ? { dateRole: date.role } : {}),
        };
        if (lifecycle) {
            items.push(dossierReview(lifecycle, itemId, source));
        } else if (!map || !text || cda.coverage) {
            items.push(dossierReview('map_unavailable', itemId, source));
        } else if (!fact || !evidence || !section.title || titles.length !== 1 || titles[0].page !== evidence.page
            || !cdaFactIsSupported(fact, cda, text, units, references.sections, references.documentDate)) {
            items.push(dossierReview('passage_missing', itemId, source));
        } else if (!date || date.day !== fact.values.date || date.positions.length === 0) {
            items.push(dossierReview('date_unverified', itemId, source));
        } else {
            candidates.push({ itemId, source, role: 'cda_document', title: fact.values.title, text: fact.values.text, date: date.day });
        }
    }
    return { candidates, items };
}
