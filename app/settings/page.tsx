'use client';

import { Palette } from 'lucide-react';
import { useRouter } from 'next/navigation';
import { useEffect } from 'react';

import { SettingsSectionLink } from '@/components/settings/settings-section-link';
import { SettingsThemeControl } from '@/components/settings/settings-theme-control';
import surface from '@/components/record-surface.module.css';
import { useLocalVoiceModelInstall } from '@/lib/hooks/effects/use-local-voice-model-install';
import { localVoiceModelView } from '@/lib/local-voice/model-install-view';
import { SETTINGS_ADVANCED_ID, SETTINGS_SECTIONS } from '@/lib/settings-navigation';
import { SettingsIndexList } from '@/components/settings/settings-index-list';

import overviewStyles from './overview.module.css';

const LEGACY_ANCHOR_REDIRECTS: Record<string, string> = {
    '#account': '/settings/profilo',
    '#ai': '/settings/intelligenza',
    '#backups': '/settings/backup',
    '#data': '/settings/repertori',
    '#operations': '/settings/diagnostica',
    '#appearance': '/settings/aspetto',
};

export default function SettingsPage() {
    const router = useRouter();
    const voiceModel = useLocalVoiceModelInstall();
    const voiceView = localVoiceModelView(voiceModel.state);
    const voiceMissing = voiceView !== null && voiceView.kind !== 'done';

    useEffect(() => {
        const target = LEGACY_ANCHOR_REDIRECTS[window.location.hash];
        if (target) router.replace(target);
    }, [router]);

    return (
        <div className={`${surface.tray} ${overviewStyles.overview}`} data-record-tray="settings-overview" data-testid="settings-overview-section">
            <section className={`${surface.island} ${overviewStyles.appearance}`} aria-labelledby="settings-appearance-title"
                data-testid="settings-preview-section" data-settings-section="appearance-preview">
                <div className={surface.islandHeader}>
                    <span className={surface.islandIcon}><Palette size={16} aria-hidden="true" /></span>
                    <h2 id="settings-appearance-title">Tema</h2>
                </div>
                <SettingsThemeControl />
                {voiceMissing ? <p className={overviewStyles.notice} role="status" data-testid="settings-voice-notice">
                    <span className={overviewStyles.noticeMark} aria-hidden="true">▲</span>
                    <span><strong>La dettatura sul Mac non è installata.</strong> Si installa da Intelligenza e riservatezza.</span>
                    <SettingsSectionLink href="/settings/intelligenza#dettatura" className="mf-button-text">Apri</SettingsSectionLink>
                </p> : null}
            </section>
            <nav className={overviewStyles.index} aria-label="Sezioni">
                <section className={surface.island} aria-label="Impostazioni quotidiane">
                    <SettingsIndexList items={SETTINGS_SECTIONS.filter(section => section.id !== SETTINGS_ADVANCED_ID)} />
                </section>
                <section className={surface.island} aria-label="Avanzate">
                    <SettingsIndexList items={SETTINGS_SECTIONS.filter(section => section.id === SETTINGS_ADVANCED_ID)} />
                </section>
            </nav>
        </div>
    );
}
