import Link from 'next/link';
import { ProviderEgressPanel } from '@/components/settings/provider-egress-panel';
import { SETTINGS_SECONDARY_BUTTON_CLASS, SettingsSectionIntro } from '@/components/settings/settings-ui';
import styles from '../chatgpt/page.module.css';

export default function ProviderEgressPage() {
    return <div className={styles.page}>
        <header className={styles.header}>
            <SettingsSectionIntro
                title="OpenAI e Anthropic"
                description="Ogni invio parte solo dopo che hai visto il testo pseudonimizzato e lo hai confermato."
            />
            <Link href="/settings/intelligenza" prefetch={false} className={`${SETTINGS_SECONDARY_BUTTON_CLASS} ${styles.returnLink}`}>Torna a Intelligenza e riservatezza</Link>
        </header>
        <ProviderEgressPanel />
    </div>;
}
