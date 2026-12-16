'use client';

// WUL-297: persistent header affordance for Privacy Mode. The header is the
// primary surface for the toggle; settings keeps only a pointer.

import { Eye, EyeOff } from 'lucide-react';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { tooltipProps } from '@/lib/ui/tooltip';
import { cn } from '@/lib/utils';

export function PrivacyModeToggle({
    showLabel = false,
    className,
}: {
    showLabel?: boolean;
    className?: string;
}) {
    const privacy = usePrivacyOptional();
    if (!privacy) return null;
    const { isPrivacyMode, togglePrivacyMode } = privacy;
    const label = isPrivacyMode ? 'Disattiva modalità riservata' : 'Attiva modalità riservata';
    const hint = isPrivacyMode
        ? 'Mostra di nuovo i nomi e gli identificativi sullo schermo'
        : 'Oscura i nomi e gli identificativi dei pazienti sullo schermo';

    return (
        <button
            type="button"
            onClick={togglePrivacyMode}
            aria-pressed={isPrivacyMode}
            aria-label={label}
            {...tooltipProps(hint)}
            data-testid="privacy-mode-header-toggle"
            className={cn(
                'inline-flex h-11 min-w-11 items-center justify-center gap-1.5 rounded-full border px-2 text-xs font-semibold transition-colors',
                isPrivacyMode
                    ? 'border-[color:color-mix(in_srgb,var(--lume-accent)_28%,transparent)] bg-[color:color-mix(in_srgb,var(--lume-accent)_12%,transparent)] text-[color:var(--lume-accent)]'
                    : 'border-[color:color-mix(in_srgb,var(--lume-ink)_20%,transparent)] bg-transparent text-[color:var(--lume-ink-muted)] hover:text-[color:var(--lume-ink)]',
                className,
            )}
        >
            {isPrivacyMode ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
            {showLabel ? <span>{isPrivacyMode ? 'Riservatezza attiva' : 'Riservatezza'}</span> : null}
        </button>
    );
}
