/** Synthetic host composition only. No archive, caller content or transport. */
import 'server-only';
import { createContentPreparation, readPreparedContent, type PreparedContentRead } from '../ai-preparation/preparation-core';
import { createCardBrokerSession, randomCardRef, type CardBrokerInstallation } from './card-broker-session';
import { assertCardSerializedBoundary, cardEmissionPlan, selectionSchema, type Card, type CardSelection } from './card-profile';
import { projectSyntheticCard, syntheticCardFixture, SYNTHETIC_CARD_CORPUS_JSON } from './synthetic-fixtures';

export type PreparedSyntheticCard = object;
export type SyntheticCardConsent = object;
export type SyntheticCardInstallation = CardBrokerInstallation;

/** Only trusted local code receives owner. The future transport receives reader
 * and opaque handles, never fixture selection, mappings or an approval boolean. */
export function createSyntheticCardBroker(input: SyntheticCardInstallation) {
    const { controls, reader } = createCardBrokerSession<CardSelection, Card, string, PreparedContentRead>(input, {
        deniedMessage: 'synthetic_card_denied',
        corpusJson: SYNTHETIC_CARD_CORPUS_JSON,
        acceptsArrays: false,
        acceptPatient: (selected) => { syntheticCardFixture(selected); },
        readPrepared: readPreparedContent,
        assertBoundary: (read, attempt) => assertCardSerializedBoundary(read, attempt.expected),
        rethrows: () => false,
    });
    const owner = Object.freeze({
        selectPatient: controls.selectPatient,
        prepare(selectionInput: CardSelection): Promise<PreparedSyntheticCard> {
            return controls.prepare(() => {
                controls.plainData(selectionInput);
                return Object.freeze(selectionSchema.parse(selectionInput));
            }, (selection, { patient, pseudonym, runner, signal }) => {
                const sourceRef = randomCardRef('src_');
                const expected = projectSyntheticCard(patient, selection, pseudonym, sourceRef);
                const job = createContentPreparation(cardEmissionPlan(expected), runner, text => JSON.parse(text), signal);
                return { selection, expected, extra: sourceRef, job };
            });
        },
        review: controls.review,
        approve: (token: PreparedSyntheticCard, reviewedPayloadSha256: string): SyntheticCardConsent => controls.approve(token, reviewedPayloadSha256),
        recompose(token: PreparedSyntheticCard, text: string): string {
            return controls.withBoundary(token, (read) => {
                if (typeof text !== 'string' || text.length > 4096) return controls.fail();
                return read.restoreText(text);
            });
        },
        resolveSource(token: PreparedSyntheticCard, reference: string) {
            return controls.resolveSource(token, (attempt) => {
                if (reference !== attempt.extra) return controls.fail();
                return { ...syntheticCardFixture(attempt.patient).localSource };
            });
        },
        revoke: controls.revoke,
        close: controls.revoke,
    });
    return Object.freeze({ owner, reader });
}
