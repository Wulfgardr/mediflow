'use client';

import { useEffect } from 'react';
import { useRouter } from 'next/navigation';

export function useAnchorEntryTraversal(renderedPathname: string) {
    const router = useRouter();
    useEffect(() => {
        const renderAnchorEntry = (event: PopStateEvent) => {
            if (event.state !== null || window.location.pathname === renderedPathname) return;
            router.replace(window.location.pathname + window.location.search + window.location.hash, { scroll: false });
        };
        window.addEventListener('popstate', renderAnchorEntry);
        return () => window.removeEventListener('popstate', renderAnchorEntry);
    }, [router, renderedPathname]);
}
