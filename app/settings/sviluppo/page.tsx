'use client';

import DataSeeder from '@/components/data-seeder';
import styles from '@/components/settings/maintenance-pages.module.css';

export default function SettingsDevelopmentPage() {
    return (
        <section className={styles.page} data-testid="settings-development-section">
            <header className={styles.intro}><h2>Sviluppo</h2><p>Strumenti di collaudo: dati dimostrativi per provare MediFlow senza pazienti reali.</p></header>
            <DataSeeder />
        </section>
    );
}
