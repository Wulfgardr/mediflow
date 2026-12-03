'use client';

import { useEffect, useId, useRef, useState, type ComponentPropsWithRef, type ReactNode, type RefObject } from 'react';
import styles from './patient-header.module.css';
import { navigationBlurGraceMs } from '@/lib/ui/clinical-tactile';

type PatientSheetMenuProps = {
    label: string;
    trigger: (props: ComponentPropsWithRef<'button'>) => ReactNode;
    children: ReactNode;
    triggerRef?: RefObject<HTMLButtonElement | null>;
    onOpen?: () => void;
    className?: string;
    navigationGrace?: boolean;
};

function menuItems(menu: HTMLDivElement | null) {
    return Array.from(menu?.querySelectorAll<HTMLElement>('[role="menuitem"]:not(:disabled):not([aria-disabled="true"])') ?? []);
}

export function PatientSheetMenu({ label, trigger, children, triggerRef: suppliedRef, onOpen, className = '', navigationGrace }: PatientSheetMenuProps) {
    const [isOpen, setIsOpen] = useState(false);
    const ownTriggerRef = useRef<HTMLButtonElement>(null);
    const triggerRef = suppliedRef ?? ownTriggerRef;
    const menuRef = useRef<HTMLDivElement>(null);
    const blurTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
    const initialFocus = useRef<'first' | 'last'>('first');
    const menuId = useId();
    const close = (restoreFocus = true) => {
        setIsOpen(false);
        if (restoreFocus) triggerRef.current?.focus();
    };
    const open = (edge: 'first' | 'last' = 'first') => {
        onOpen?.();
        initialFocus.current = edge;
        if (isOpen) {
            const candidates = menuItems(menuRef.current);
            (edge === 'last' ? candidates.at(-1) : candidates[0])?.focus();
        }
        setIsOpen(true);
    };
    useEffect(() => {
        if (!isOpen) return;
        const candidates = menuItems(menuRef.current);
        const position = () => {
            const menu = menuRef.current, trigger = triggerRef.current;
            if (!menu || !trigger) return;
            const anchor = trigger.getBoundingClientRect();
            const viewportWidth = document.documentElement.clientWidth;
            menu.style.left = `${Math.max(8, Math.min(anchor.right - menu.offsetWidth, viewportWidth - menu.offsetWidth - 8))}px`;
            menu.style.top = `${Math.max(8, Math.min(anchor.bottom + 6, window.innerHeight - menu.offsetHeight - 8))}px`;
        };
        position();
        (initialFocus.current === 'last' ? candidates.at(-1) : candidates[0])?.focus();
        window.addEventListener('resize', position);
        window.addEventListener('scroll', position, true);
        const observer = new ResizeObserver(position);
        if (menuRef.current) observer.observe(menuRef.current);
        const closeOutside = (event: PointerEvent) => {
            const target = event.target as Node;
            if (!menuRef.current?.contains(target) && !triggerRef.current?.contains(target)) setIsOpen(false);
        };
        document.addEventListener('pointerdown', closeOutside);
        return () => {
            clearTimeout(blurTimer.current);
            observer.disconnect();
            document.removeEventListener('pointerdown', closeOutside);
            window.removeEventListener('resize', position);
            window.removeEventListener('scroll', position, true);
        };
    }, [isOpen, triggerRef]);
    return <div className={`${styles.actionsMenu} ${className}`} onFocus={() => clearTimeout(blurTimer.current)} onBlur={event => {
        clearTimeout(blurTimer.current);
        if (menuRef.current?.contains(event.relatedTarget) || event.relatedTarget === triggerRef.current) return;
        if (navigationGrace && isOpen && !event.relatedTarget) blurTimer.current = setTimeout(() => setIsOpen(false), navigationBlurGraceMs);
        else setIsOpen(false);
    }} onKeyDown={event => {
        if (isOpen && (event.key === 'Escape' || event.key === 'Tab')) { event.preventDefault(); event.stopPropagation(); close(); }
    }}>
        {trigger({ ref: triggerRef, type: 'button', 'aria-expanded': isOpen, 'aria-haspopup': 'menu', 'aria-controls': isOpen ? menuId : undefined,
            onClick: () => isOpen ? close() : open(), onKeyDown: event => {
                if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
                    event.preventDefault(); open(event.key === 'ArrowUp' ? 'last' : 'first');
                }
            } })}
        {isOpen ? <div id={menuId} ref={menuRef} role="menu" aria-label={label}
            className={`mf-popover ${styles.menu}`} onClick={event => {
                const item = event.target instanceof Element ? event.target.closest('[role="menuitem"]') : null;
                if (item) close(item instanceof HTMLButtonElement && event.currentTarget.contains(document.activeElement));
            }} onKeyDown={event => {
                const candidates = menuItems(menuRef.current);
                const index = candidates.indexOf(document.activeElement as HTMLElement);
                let next: number | undefined;
                if (event.key === 'ArrowDown') next = (index + 1) % candidates.length;
                if (event.key === 'ArrowUp') next = (index - 1 + candidates.length) % candidates.length;
                if (event.key === 'Home') next = 0;
                if (event.key === 'End') next = candidates.length - 1;
                if (event.key.length === 1 && event.key.trim() && !event.altKey && !event.ctrlKey && !event.metaKey) {
                    const letter = event.key.toLocaleLowerCase('it-IT');
                    const match = [...candidates.slice(index + 1), ...candidates.slice(0, index + 1)]
                        .find(item => item.textContent?.trim().toLocaleLowerCase('it-IT').startsWith(letter));
                    if (match) next = candidates.indexOf(match);
                }
                if (next !== undefined) { event.preventDefault(); candidates[next]?.focus(); }
            }}>
            {children}
        </div> : null}
    </div>;
}
