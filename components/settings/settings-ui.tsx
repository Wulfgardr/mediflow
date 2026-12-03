import styles from './settings-lume.module.css';
import proposalStyles from './settings-proposal.module.css';

/* LUME-110/68 */
export const SETTINGS_CARD_CLASS = styles.settingSurface;
export const SETTINGS_SECTION_CARD_CLASS = styles.settingLayer;
export const SETTINGS_INPUT_CLASS = styles.settingInput;
export const SETTINGS_LABEL_CLASS = styles.settingLabel;
export const SETTINGS_PRIMARY_BUTTON_CLASS = 'mf-button-primary';
export const SETTINGS_SECONDARY_BUTTON_CLASS = 'mf-button-secondary';

/* WUL-676: proposal copy is explicit and presentation-only. The
   original description remains available on every non-proposal surface and
   inside the proposal disclosure when the short copy differs. */
const PROPOSAL_INTRO_COPY: Record<string, string> = {
    'Funzioni cliniche': 'Scegli quali funzioni usare nella cartella.',
    'Governance e rollout': 'Confronto modelli e stato di rilascio.',
};

export function SettingsSectionIntro({
    title,
    description,
}: {
    title: string;
    description: string;
}) {
    const proposalDescription = PROPOSAL_INTRO_COPY[title] ?? description;

    return (
        <div className={styles.sectionIntro}>
            <h2>{title}</h2>
            <div className={proposalStyles.proposalDescription}>
                <p>{proposalDescription}</p>
                {proposalDescription !== description ? (
                    <details className={proposalStyles.proposalDetail}>
                        <summary>Dettagli</summary>
                        <p>{description}</p>
                    </details>
                ) : null}
            </div>
            <p className={proposalStyles.originalDescription}>{description}</p>
        </div>
    );
}
