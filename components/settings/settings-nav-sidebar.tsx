'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import { ChevronRight, Search } from 'lucide-react';
import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';

import {
    SETTINGS_ADVANCED_ID,
    SETTINGS_OVERVIEW,
    SETTINGS_SECTIONS,
    isSettingsItemActive,
    isSettingsSectionOpen,
    type SettingsNavItem,
    type SettingsNavSection,
} from '@/lib/settings-navigation';
import { cn } from '@/lib/utils';

import navigation from './settings-navigation.module.css';
import { SettingsSectionLink } from './settings-section-link';

function NavLink({ item, pathname, testId, child = false }: { item: SettingsNavItem; pathname: string; testId: string; child?: boolean }) {
    const active = isSettingsItemActive(item, pathname);
    return (
        <SettingsSectionLink
            href={item.href}
            aria-current={active ? 'page' : undefined}
            data-state={active ? 'active' : 'idle'}
            data-testid={testId}
            className={cn(navigation.item, child && navigation.child, item.tone === 'danger' && navigation.danger)}
        >
            {item.label}
        </SettingsSectionLink>
    );
}

function NavBranch({ section, pathname }: { section: SettingsNavSection & { children: SettingsNavItem[] }; pathname: string }) {
    const [toggled, setToggled] = useState<{ pathname: string; open: boolean } | null>(null);
    const open = toggled?.pathname === pathname ? toggled.open : isSettingsSectionOpen(section, pathname);
    const regionId = `settings-nav-branch-${section.id}`;
    return (
        <li className={navigation.branch} data-nav-branch={section.id} data-expanded={open}>
            <div className={navigation.branchHead}>
                <NavLink item={section} pathname={pathname} testId={`settings-nav-${section.id}`} />
                <button {...tooltipProps("Mostra o nascondi le pagine della sezione")} type="button" className={navigation.branchToggle} aria-expanded={open} aria-controls={regionId}
                    aria-label={open ? `Chiudi ${section.label}` : `Apri ${section.label}`}
                    data-testid={`settings-nav-toggle-${section.id}`}
                    onClick={() => setToggled({ pathname, open: !open })}>
                    <ChevronRight size={16} aria-hidden="true" />
                </button>
            </div>
            <ul id={regionId} className={navigation.items} hidden={!open}>
                {section.children.map(child => (
                    <li key={child.id}>
                        <NavLink item={child} pathname={pathname} testId={`settings-nav-${child.id}`} child />
                    </li>
                ))}
            </ul>
        </li>
    );
}

function NavGroups({ pathname }: { pathname: string }) {
    const daily = SETTINGS_SECTIONS.filter(section => section.id !== SETTINGS_ADVANCED_ID);
    const advanced = SETTINGS_SECTIONS.filter(section => section.id === SETTINGS_ADVANCED_ID);
    const renderSection = (section: SettingsNavSection) => section.children
        ? <NavBranch key={section.id} section={{ ...section, children: section.children }} pathname={pathname} />
        : <li key={section.id}><NavLink item={section} pathname={pathname} testId={`settings-nav-${section.id}`} /></li>;
    return (
        <div className={navigation.groups}>
            <ul className={navigation.items}>
                <li><NavLink item={SETTINGS_OVERVIEW} pathname={pathname} testId={`settings-nav-${SETTINGS_OVERVIEW.id}`} /></li>
                {daily.map(renderSection)}
            </ul>
            <ul className={cn(navigation.items, navigation.advanced)}>
                {advanced.map(renderSection)}
            </ul>
        </div>
    );
}

function mobileStripItems(pathname: string): Array<{ item: SettingsNavItem; child: boolean }> {
    return [
        { item: SETTINGS_OVERVIEW, child: false },
        ...SETTINGS_SECTIONS.flatMap(section => [
            { item: section as SettingsNavItem, child: false },
            ...(section.children && isSettingsSectionOpen(section, pathname)
                ? section.children.map(item => ({ item, child: true }))
                : []),
        ]),
    ];
}

export function SettingsNavSidebar({ onSearchRequest }: { onSearchRequest?: () => void }) {
    const pathname = usePathname();
    const stripRef = useRef<HTMLDivElement>(null);
    const desktopRef = useRef<HTMLDivElement>(null);
    const [desktopOverflows, setDesktopOverflows] = useState(false);
    useEffect(() => {
        const desktop = desktopRef.current;
        const pane = desktop?.closest('aside');
        if (!desktop || !pane) return;
        const revealCurrent = () => {
            if (!pane.clientHeight || !desktop.clientHeight) return;
            setDesktopOverflows(pane.scrollHeight > pane.clientHeight + 1);
            const current = desktop.querySelector<HTMLElement>('[aria-current="page"]');
            if (!current) return;
            const item = current.getBoundingClientRect(), viewport = pane.getBoundingClientRect();
            const hintHeight = desktop.querySelector<HTMLElement>('[data-index-hint]')?.offsetHeight ?? 0;
            if (item.top < viewport.top + hintHeight) pane.scrollTop += item.top - viewport.top - hintHeight;
            else if (item.bottom > viewport.bottom) pane.scrollTop += item.bottom - viewport.bottom;
        };
        revealCurrent();
        const observer = new ResizeObserver(revealCurrent);
        observer.observe(pane);
        observer.observe(desktop);
        return () => observer.disconnect();
    }, [pathname]);
    useEffect(() => {
        const strip = stripRef.current;
        if (!strip) return;
        const revealCurrent = () => {
            const current = strip.querySelector<HTMLElement>('[aria-current="page"]');
            if (!current || !strip.clientWidth) return;
            const item = current.getBoundingClientRect(), viewport = strip.getBoundingClientRect();
            if (item.left < viewport.left) strip.scrollLeft += item.left - viewport.left;
            else if (item.right > viewport.right) strip.scrollLeft += item.right - viewport.right;
        };
        revealCurrent();
        const observer = new ResizeObserver(revealCurrent);
        observer.observe(strip);
        return () => observer.disconnect();
    }, [pathname]);
    return (
        <nav aria-label="Sezioni impostazioni" data-testid="settings-nav-sidebar" data-overview={pathname === "/settings" || pathname === "/settings/"} className={navigation.root}>
            <div ref={stripRef} data-settings-strip className={navigation.mobileStrip} aria-describedby="settings-scroll-hint">
                {mobileStripItems(pathname).map(({ item, child }) => (
                    <NavLink key={item.id} item={item} pathname={pathname} testId={`settings-nav-mobile-${item.id}`} child={child} />
                ))}
            </div>
            <div className={navigation.mobileTools}>
                <span id="settings-scroll-hint" className={navigation.scrollHint}>Scorri per altre sezioni <span aria-hidden="true">↔</span></span>
                {onSearchRequest && <button {...tooltipProps("Cerca tra le impostazioni", "⌘K")} type="button" onClick={onSearchRequest} aria-label="Cerca impostazione" data-testid="settings-search-trigger-mobile" className={navigation.mobileStripSearch}><Search size={16} aria-hidden="true" />Cerca impostazione</button>}
            </div>

            <div ref={desktopRef} className={navigation.desktopSidebar}>
                {desktopOverflows || onSearchRequest ? (
                    <div data-index-hint className={navigation.desktopHead}>
                        {desktopOverflows && <span className={navigation.desktopScrollHint}>Scorri l’indice <span aria-hidden="true">↕</span></span>}
                        {onSearchRequest ? (
                            <button {...tooltipProps("Cerca tra le impostazioni", "⌘K")}
                                type="button"
                                onClick={onSearchRequest}
                                data-testid="settings-search-trigger"
                                className={navigation.searchButton}
                            >
                                <span><Search aria-hidden="true" /> Cerca impostazione</span>
                                <kbd className={navigation.shortcut}>⌘K</kbd>
                            </button>
                        ) : null}
                    </div>
                ) : null}
                <NavGroups pathname={pathname} />
            </div>
        </nav>
    );
}
