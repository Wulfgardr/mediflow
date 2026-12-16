import { usePathname } from 'next/navigation';
import { useEffect, useRef } from 'react';

export function useToastRouteExpiry(onRouteChange: () => void) {
    const pathname = usePathname();
    const seen = useRef(pathname);
    useEffect(() => {
        if (seen.current === pathname) return;
        seen.current = pathname;
        onRouteChange();
    }, [pathname, onRouteChange]);
}
