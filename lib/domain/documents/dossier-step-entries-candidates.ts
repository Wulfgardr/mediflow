import { diagnosisName, dossierFactId, unitText, type DossierEvidence, type DossierFact, type DossierFactValues, type DossierUnit } from './dossier-import';
import { parseStepReference, type DossierStepEntryInformant, type DossierStepEntryStatus } from './dossier-step-entries-contract';
import type { DossierStepEntriesVerification, DossierVerifiedStepEntry } from './dossier-step-entries-verifier';
import type { DossierStep } from './dossier-step-map';

export const DOSSIER_MODEL_ONLY_REASON = 'Proposta ricavata solo dal modello.';

export type DossierModelCandidate = Omit<DossierFact, 'origin' | 'decidedBy' | 'recordId' | 'cdaEvidence' | 'decision'> & Readonly<{
    origin: 'model';
    decision: 'pending';
    stepIds: readonly string[];
    reviewReasons: readonly string[];
}>;

export type DossierModelCandidateSource = Readonly<{ text: string | null; units: readonly DossierUnit[] }>;

const INFORMANT_LABELS: Readonly<Record<DossierStepEntryInformant, string>> = {
    patient: 'paziente', physician: 'medico', unspecified: 'non specificato', mother: 'madre', father: 'padre',
    spouse: 'coniuge', son: 'figlio', daughter: 'figlia', brother: 'fratello', sister: 'sorella',
    other_relative: 'familiare', companion: 'accompagnatore',
};

const THERAPY_STATUS: Partial<Record<DossierStepEntryStatus, string>> = {
    present: 'active', decided: 'active', suspended: 'suspended', past: 'completed',
};

const CERTAINTY: Partial<Record<DossierStepEntryStatus, string>> = {
    hypothetical: 'ipotetico', to_evaluate: 'da valutare', undecided_by_source: 'non deciso dalla fonte', cancelled: 'annullato',
};

function values(verified: DossierVerifiedStepEntry): DossierFactValues {
    const { entry, eventDate } = verified;
    const qualifiers: DossierFactValues = {
        subject: entry.subject === 'patient' ? 'paziente' : 'familiare',
        reportedBy: INFORMANT_LABELS[entry.reportedBy],
        ...(CERTAINTY[entry.status] ? { certainty: CERTAINTY[entry.status]! } : {}),
        ...(entry.status === 'past' ? { temporality: 'pregresso' } : {}),
    };
    switch (entry.kind) {
        case 'therapy': return {
            drugName: entry.concept, dosage: entry.dose, status: THERAPY_STATUS[entry.status] ?? '',
            ...(entry.status === 'suspended' ? { endDate: eventDate } : { startDate: '', proposedStartDate: entry.status === 'past' ? '' : eventDate }),
            ...qualifiers,
        };
        case 'diagnosis': return { description: diagnosisName(entry.concept), date: eventDate, ...qualifiers };
        case 'service_prescription': return {
            serviceName: entry.concept, category: '', prescribedAt: entry.status === 'decided' ? eventDate : '',
            ...(entry.status === 'performed' ? { performedAt: eventDate } : {}), ...qualifiers,
        };
        case 'anamnesis': return { title: 'Anamnesi da documento', text: entry.concept, date: eventDate, ...qualifiers };
    }
}

function stepEvidence(step: DossierStep, source: DossierModelCandidateSource): DossierEvidence | null {
    const location = parseStepReference(step.id);
    if (!source.text || !location) return null;
    const units = location.page > 0 ? source.units.filter((unit) => unit.kind !== 'page' || unit.index === location.page) : source.units;
    for (const unit of units) {
        const body = unitText(source.text, unit);
        const start = body.indexOf(step.text);
        if (start >= 0 && body.indexOf(step.text, start + 1) < 0) {
            return { unit: unit.index, start, end: start + step.text.length, excerpt: step.text };
        }
    }
    return null;
}

export function dossierModelCandidates(verification: DossierStepEntriesVerification, source: DossierModelCandidateSource): DossierModelCandidate[] {
    if (verification.abstention !== 'none') return [];
    return verification.entries.flatMap((verified): DossierModelCandidate[] => {
        if (verified.outcome === 'discarded') return [];
        const factValues = values(verified);
        const evidence = verified.steps.length ? stepEvidence(verified.steps[0], source) : null;
        if (verified.entry.kind === 'diagnosis' && !factValues.description) return [];
        return [{
            factId: dossierFactId(verified.entry.kind, evidence?.unit ?? 0, evidence?.start ?? verified.index, factValues),
            kind: verified.entry.kind,
            origin: 'model',
            evidence,
            negated: verified.entry.status === 'negated',
            values: factValues,
            decision: 'pending',
            stepIds: verified.steps.map((step) => step.id),
            reviewReasons: [DOSSIER_MODEL_ONLY_REASON, ...verified.doubts.map((doubt) => doubt.message)],
        }];
    });
}
