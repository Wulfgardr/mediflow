'use client';

import AiRolloutReadinessPanel from '@/components/settings/ai-rollout-readiness-panel';
import { SettingsSectionIntro } from '@/components/settings/settings-ui';

export default function SettingsAiGovernancePage() {
    return (
        <section className="grid min-w-0 gap-[10px]" data-testid="settings-ai-governance-section">
            <SettingsSectionIntro
                title="Verifiche dei modelli"
                description="Prontezza delle funzioni assistite prima dell’uso."
            />

            <AiRolloutReadinessPanel />
        </section>
    );
}
