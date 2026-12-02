'use client';

import Link from 'next/link';
import { useState, type ComponentProps } from 'react';

type SettingsSectionLinkProps = Omit<ComponentProps<typeof Link>, 'prefetch'>;

export function SettingsSectionLink({ onPointerEnter, onFocus, ...props }: SettingsSectionLinkProps) {
    const [intent, setIntent] = useState(false);
    return (
        <Link
            {...props}
            prefetch={intent ? null : false}
            onPointerEnter={event => {
                setIntent(true);
                onPointerEnter?.(event);
            }}
            onFocus={event => {
                setIntent(true);
                onFocus?.(event);
            }}
        />
    );
}
