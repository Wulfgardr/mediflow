'use client';

import { usePrivacy } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import { cn } from '@/lib/utils';
import type { ReactNode } from 'react';

export default function PrivacyBlur({ children, className, interactive }: { children: ReactNode; className?: string; intensity?: 'sm' | 'md' | 'lg'; interactive?: boolean }) {
    const { isPrivacyMode } = usePrivacy();
    if (!isPrivacyMode) return <span className={className}>{children}</span>;
    return (
        <span className={cn('liquid-blur select-none', className)}
            data-privacy-masked="true" data-privacy-interactive={interactive}
            {...tooltipProps('Dato nascosto dalla modalità riservata')}>
            {interactive ? children : <><span className="sr-only">Dato nascosto</span><span className="contents" aria-hidden="true" inert>{children}</span></>}
        </span>
    );
}
