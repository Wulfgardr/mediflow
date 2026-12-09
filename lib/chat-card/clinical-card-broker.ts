/** Private native owner composition. No transport or archive authority. */
import 'server-only';
import { createCardBrokerSession, randomCardRef, type CardBrokerInstallation } from './card-broker-session';
import { assertClinicalBoundary, clinicalSelectionSchema, type ClinicalProfile, type ClinicalSelection, CLINICAL_PROFILE_VERSION } from './clinical-profile';
import { ClinicalRowDenied, knownClinicalIdentifiersSchema, type KnownClinicalIdentifiers } from './clinical-identifiers';
import { CLINICAL_CORPUS_JSON } from './clinical-fixtures';
import { createClinicalPreparation, readPreparedContent } from './clinical-preparation';

export type PreparedClinicalCard = object;
export type ClinicalCardConsent = object;
export type ClinicalCardInstallation = CardBrokerInstallation;

/** Only trusted local code receives owner. The future transport receives reader
 * and opaque handles, never fixture selection, mappings or an approval boolean. */
export function createClinicalCardBroker(input: ClinicalCardInstallation) {
    const { controls, reader } = createCardBrokerSession<ClinicalSelection, ClinicalProfile, KnownClinicalIdentifiers, ReturnType<typeof readPreparedContent>>(input, {
        deniedMessage: 'clinical_card_denied',
        corpusJson: CLINICAL_CORPUS_JSON,
        acceptsArrays: true,
        acceptPatient: (selected) => { if (!selected || selected.length > 256) controls.fail(); },
        readPrepared: readPreparedContent,
        assertBoundary: (read, attempt) => assertClinicalBoundary(read, attempt.expected, attempt.extra),
        rethrows: (error) => error instanceof ClinicalRowDenied,
    });
    const owner = Object.freeze({
        selectPatient: controls.selectPatient,
        prepare(selectionInput: ClinicalSelection, knownInput: KnownClinicalIdentifiers): Promise<PreparedClinicalCard> {
            return controls.prepare(() => {
                controls.plainData(selectionInput); controls.plainData(knownInput);
                const known = knownClinicalIdentifiersSchema.parse(knownInput);
                return { known, selection: Object.freeze(clinicalSelectionSchema.parse(selectionInput)) };
            }, ({ known, selection }, { pseudonym, runner, signal }) => {
                const expected: ClinicalProfile = { profile: CLINICAL_PROFILE_VERSION, version: 1, pseudonym,
                    diagnoses: selection.diagnoses.map(text => ({ text, sourceRef: randomCardRef('src_') })),
                    noteExcerpts: selection.noteExcerpts.map(text => ({ text, sourceRef: randomCardRef('src_') })) };
                return { selection, expected, extra: known, job: createClinicalPreparation(expected, runner, signal, known) };
            });
        },
        review: controls.review,
        approve: (token: PreparedClinicalCard, reviewedPayloadSha256: string): ClinicalCardConsent => controls.approve(token, reviewedPayloadSha256),
        resolveSource(token: PreparedClinicalCard, reference: string) {
            return controls.resolveSource(token, (attempt) => {
                const row = [...attempt.expected.diagnoses, ...attempt.expected.noteExcerpts].find(row => row.sourceRef === reference) ?? controls.fail();
                return { text: row.text };
            });
        },
        revoke: controls.revoke,
        close: controls.revoke,
    });
    return Object.freeze({ owner, reader });
}
