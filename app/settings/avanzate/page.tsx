import { SettingsIndexList } from '@/components/settings/settings-index-list';
import styles from '@/components/settings/account-pages.module.css';
import { SETTINGS_ADVANCED_ID, SETTINGS_SECTIONS } from '@/lib/settings-navigation';

const advancedItems = SETTINGS_SECTIONS.find(section => section.id === SETTINGS_ADVANCED_ID)?.children ?? [];
const routineItems = advancedItems.filter(item => item.tone !== 'danger');
const irreversibleItems = advancedItems.filter(item => item.tone === 'danger');

export default function SettingsAdvancedPage() {
    return (
        <section className={styles.page} data-testid="settings-advanced-section" aria-labelledby="settings-advanced-title">
            <header className={styles.intro}>
                <h2 id="settings-advanced-title">Avanzate</h2>
                <p>Regolazioni che servono di rado. Si trovano anche con la ricerca.</p>
            </header>
            <nav className={styles.section} aria-label="Voci avanzate">
                <SettingsIndexList items={routineItems} />
            </nav>
            <section className={styles.section} aria-labelledby="settings-advanced-irreversible">
                <h3 id="settings-advanced-irreversible" className={styles.heading}>Azione irreversibile</h3>
                <SettingsIndexList items={irreversibleItems} />
            </section>
        </section>
    );
}
