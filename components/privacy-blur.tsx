'use client';

import { usePrivacy } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import { cn } from '@/lib/utils';
import { ReactNode } from 'react';

interface PrivacyBlurProps {
    children: ReactNode;
    className?: string;
    intensity?: 'sm' | 'md' | 'lg';
}

export default function PrivacyBlur({ children, className, intensity = 'md' }: PrivacyBlurProps) {
    const { isPrivacyMode } = usePrivacy();

    if (!isPrivacyMode) {
        return <span className={className}>{children}</span>;
    }

    return (
        <span
            className={cn(
                "liquid-blur select-none",
                intensity === 'sm' && "blur-[3px]",
                intensity === 'md' && "blur-[5px]",
                intensity === 'lg' && "blur-[8px]",
                className
            )}
            data-privacy-masked="true"
            {...tooltipProps('Dato nascosto dalla modalità riservata')}
        >
            {children}
        </span>
    );
}
