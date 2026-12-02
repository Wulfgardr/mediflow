import { ArrowRight } from 'lucide-react';

import type { SettingsNavItem } from '@/lib/settings-navigation';

import styles from './settings-index-list.module.css';
import { SettingsSectionLink } from './settings-section-link';

export function SettingsIndexList({ items }: { items: SettingsNavItem[] }) {
    return (
        <ul className={styles.list}>
            {items.map(item => (
                <li key={item.id}>
                    <SettingsSectionLink href={item.href} className={styles.indexLink}
                        data-testid={`settings-overview-link-${item.id}`} data-tone={item.tone ?? 'default'}>
                        <span><strong>{item.label}</strong><small>{item.description}</small></span>
                        <ArrowRight size={16} aria-hidden="true" />
                    </SettingsSectionLink>
                </li>
            ))}
        </ul>
    );
}
