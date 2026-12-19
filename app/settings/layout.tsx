'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import type { ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import { ArrowLeft } from 'lucide-react';
import styles from '@/components/settings/settings-lume.module.css';
import navigation from '@/components/settings/settings-navigation.module.css';
import surface from '@/components/record-surface.module.css';

import { Kree8WorkspaceShell } from '@/components/kree8/kree8-workspace-shell';
import { SettingsNavSidebar } from '@/components/settings/settings-nav-sidebar';
import { SettingsSearchOverlay, useSettingsSearch } from '@/components/settings/settings-search';
import { settingsPageHeading, settingsReturnTarget } from '@/lib/settings-navigation';

export default function SettingsLayout({ children }: { children: ReactNode }) {
    const pathname = usePathname();
    const isSubroute = pathname?.startsWith('/settings/') && pathname !== '/settings/';
    const { isSearchOpen, openSearch, closeSearch } = useSettingsSearch();
    const returnTarget = settingsReturnTarget(pathname ?? '/settings');
    const heading = settingsPageHeading(pathname ?? '/settings');

    return (
        <Kree8WorkspaceShell title={heading.title} parent={heading.parent}>
            <div data-runtime-settings className={`${navigation.workspace} ${styles.spacing}`}>
                <aside className={navigation.indexPane}>
                    <SettingsNavSidebar onSearchRequest={openSearch} />
                </aside>
                <div className={navigation.content} data-testid="settings-subroute-content">
                    {isSubroute ? (
                        <>
                            <Link {...tooltipProps("Torna alla pagina precedente")} href={returnTarget.href} className={navigation.returnLink} data-priority={pathname === '/settings/zona-pericolo' ? 'return' : undefined}>
                                <ArrowLeft size={16} aria-hidden="true" />
                                {returnTarget.label}
                            </Link>
                            <div className={`${surface.tray} ${styles.subroute}`} data-record-tray="settings">{children}</div>
                        </>
                    ) : children}
                </div>
            </div>

            <SettingsSearchOverlay open={isSearchOpen} onClose={closeSearch} />
        </Kree8WorkspaceShell>
    );
}
