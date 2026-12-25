'use client';

import { usePrivacy } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import { cn } from '@/lib/utils';
import { ReactNode } from 'react';

interface PrivacyBlurProps {
    children: ReactNode;
    className?: string;
    intensity?: 'sm' | 'md' | 'lg';
    interactive?: boolean;
}

const BLUR_INTENSITY = { sm: 'blur-[3px]', md: 'blur-[5px]', lg: 'blur-[8px]' } as const;

export default function PrivacyBlur({ children, className, intensity = 'md', interactive }: PrivacyBlurProps) {
    const { isPrivacyMode } = usePrivacy();
    if (!isPrivacyMode) return <span className={className}>{children}</span>;
    return (
        <span className={cn('liquid-blur select-none', BLUR_INTENSITY[intensity], className)}
            data-privacy-masked="true" {...tooltipProps('Dato nascosto dalla modalità riservata')}>
            {interactive ? children : <><span className="sr-only">Dato nascosto</span><span className="contents" aria-hidden="true" inert>{children}</span></>}
        </span>
    );
}
