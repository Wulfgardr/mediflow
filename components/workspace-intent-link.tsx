'use client';

import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { useCallback, type ComponentProps } from 'react';
import { db } from '@/lib/db';
import { navigationIntent } from '@/lib/ui/clinical-tactile';
import { prefetchWorkspacePatientDirectory } from '@/lib/workspace-patient-directory';

export function WorkspaceIntentLink({ href, ...props }: Omit<ComponentProps<typeof Link>, 'href' | 'ref' | 'prefetch'> & { href: string }) {
    const router = useRouter();
    const bindIntent = useCallback((link: HTMLAnchorElement) => {
        const signal = db.getSessionReadSignal();
        const intent = navigationIntent(() => {
            if (signal.aborted || !link.isConnected || link.getAttribute('aria-current') === 'page' || document.visibilityState !== 'visible') return;
            if (href.startsWith('/?area=') && window.location.pathname === '/') return;
            router.prefetch(href);
            if (href === '/?area=incarico') void prefetchWorkspacePatientDirectory(signal).catch(() => undefined);
        });
        const enter = (event: PointerEvent) => { if (event.pointerType !== 'touch') intent.enter('pointer'); };
        const leave = () => intent.leave('pointer');
        const focus = () => intent.enter('focus');
        const blur = () => intent.leave('focus');
        link.addEventListener('pointerenter', enter);
        link.addEventListener('pointerleave', leave);
        link.addEventListener('focus', focus);
        link.addEventListener('blur', blur);
        return () => {
            intent.cancel();
            link.removeEventListener('pointerenter', enter);
            link.removeEventListener('pointerleave', leave);
            link.removeEventListener('focus', focus);
            link.removeEventListener('blur', blur);
        };
    }, [href, router]);
    return <Link {...props} href={href} prefetch={false} ref={bindIntent} />;
}
