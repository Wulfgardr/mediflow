'use client';

// WUL-297 Aspetto: moved from the monolithic settings page.

import { tooltipProps } from '@/lib/ui/tooltip';
import { useRuntimeTwinDesign } from '@/components/runtime-twin-design';
import { SettingsThemeControl } from '@/components/settings/settings-theme-control';
import { useUIAccessibility } from '@/components/ui-accessibility-provider';
import { usePrivacy } from '@/components/privacy-provider';
import styles from '@/components/settings/account-pages.module.css';

export default function SettingsAppearancePage() {
    const {
        reduceMotion,
        setReduceMotion,
    } = useUIAccessibility();
    const { isPrivacyMode, togglePrivacyMode } = usePrivacy();
    const { enabled, composition, setComposition } = useRuntimeTwinDesign();

    return (
        <section className={styles.page} data-testid="settings-appearance-section">
            {enabled && <fieldset className={styles.section} data-testid="settings-navigation-layout">
                <legend><h2 className={styles.heading}>Navigazione</h2></legend>
                {([
                    { value: 'stream', title: 'Barra superiore', detail: 'Diario come ingresso della cartella' },
                    { value: 'workbench', title: 'Barra laterale', detail: 'Riepilogo come ingresso della cartella' },
                ] as const).map(({value, title, detail}) => <label key={value} className={styles.row}>
                    <span><strong className={styles.strong}>{title}</strong><span className={styles.copy}>{detail}</span></span>
                    <input {...tooltipProps("Scegli la disposizione della pagina")} type="radio" name="navigation-layout" value={value} aria-label={title}
                        checked={composition === value}
                        onChange={() => { setComposition(value); }} />
                </label>)}
            </fieldset>}
            <div className={styles.section} data-testid="ui-accessibility-controls">
                <h2 className={styles.heading}>Tema e movimento</h2>
                <div className={styles.row}>
                    <strong className={styles.strong}>Tema interfaccia</strong><SettingsThemeControl />
                </div>
                <button {...tooltipProps("Limita le animazioni")} type="button" onClick={() => setReduceMotion(!reduceMotion)} aria-pressed={reduceMotion} className={`${styles.row} ${styles.preference}`}>
                    <span><strong className={styles.strong}>Riduci movimento</strong></span>
                    <span>{reduceMotion ? 'Attivo' : 'Disattivo'}</span>
                </button>
                <button {...tooltipProps("Nascondi i dati sensibili sullo schermo")} type="button" onClick={togglePrivacyMode} aria-pressed={isPrivacyMode} data-testid="settings-privacy-mode-pointer" className={`${styles.row} ${styles.preference}`}>
                    <span><strong className={styles.strong}>Offuscamento dati</strong><span className={styles.copy}>Offusca alcuni dati sullo schermo. Non blocca la sessione.</span></span>
                    <span>{isPrivacyMode ? 'Attiva' : 'Spenta'}</span>
                </button>
            </div>
        </section>
    );
}
