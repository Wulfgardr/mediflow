import { tooltipProps } from '@/lib/ui/tooltip';
import Link from 'next/link';
import { ProviderEgressPanel } from '@/components/settings/provider-egress-panel';
import { SETTINGS_SECONDARY_BUTTON_CLASS, SettingsSectionIntro } from '@/components/settings/settings-ui';
import { providerEgressStatus } from '@/lib/ai-provider-egress/provider-egress';
import { requireSession } from '@/lib/security/server-auth';
import styles from '../chatgpt/page.module.css';

export const dynamic = 'force-dynamic';

export default async function ProviderEgressPage() {
    const status = await requireSession() ? providerEgressStatus() : null;
    return <div className={styles.page}>
        <header className={styles.header}>
            <SettingsSectionIntro
                title="OpenAI e Anthropic"
                description="Oggi esce solo un documento di prova: i documenti dei pazienti restano sul Mac."
            />
            <Link {...tooltipProps("Rivedi canali e autorizzazioni")} href="/settings/intelligenza" prefetch={false} className={`${SETTINGS_SECONDARY_BUTTON_CLASS} ${styles.returnLink}`}>Torna a Intelligenza e riservatezza</Link>
        </header>
        <ProviderEgressPanel status={status} />
    </div>;
}
