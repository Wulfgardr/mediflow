/* @Codex UI06: test-only outer boundaries. NOT an implementation of auth, a router, a provider, or Fabric.
   Production ScaleEngine, ConfirmProvider, RuntimeTwinDesignProvider, cards and CSS are NOT mocked. */
import { useState, useSyncExternalStore, type AnchorHTMLAttributes, type ReactNode } from 'react';

const listeners = new Set<() => void>();
let locked = false;
export const boundaryState = {
    lock(value: boolean) { locked = value; for (const notify of listeners) notify(); },
};
export function useSecurity() {
    const isLocked = useSyncExternalStore(callback => { listeners.add(callback); return () => { listeners.delete(callback); }; }, () => locked, () => false);
    return { isLocked };
}
export function FixturePrivacy({ children }: { children: ReactNode; intensity?: string }) { return <>{children}</>; }
export function FixtureLink({ prefetch: _prefetch, ...props }: AnchorHTMLAttributes<HTMLAnchorElement> & { prefetch?: boolean | 'auto' | null }) { return <a {...props} />; }
export function usePathname() { return window.location.pathname; }
export function useParams() { return { id: 'ui06-patient' }; }
export function useSearchParams() { return new URLSearchParams(window.location.search); }
export function useRouter() { return { push: (href: string) => window.location.assign(href) }; }
export function Kree8WorkspaceShell({ children, title, parent }: { children: ReactNode; title: string; parent?: { href: string; label: string } }) {
    return <main><header>{parent ? <a href={parent.href}>{parent.label}</a> : null}<h1>{title}</h1></header>{children}</main>;
}
export function SettingsSearchOverlay({ open, onClose }: { open: boolean; onClose: () => void }) { return open ? <div role="dialog" aria-label="Ricerca fixture"><button onClick={onClose}>Chiudi ricerca</button></div> : null; }
export function useSettingsSearch() { const [isSearchOpen, setOpen] = useState(false); return { isSearchOpen, openSearch: () => setOpen(true), closeSearch: () => setOpen(false) }; }
