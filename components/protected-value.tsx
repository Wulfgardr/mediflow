import { Lock } from 'lucide-react';

export function ProtectedValue() {
    return <span className="inline-flex items-center gap-1 text-xs text-[color:var(--lume-ink-muted)]" data-testid="protected-value">
        <Lock className="w-3 h-3" aria-hidden="true" />Dato protetto
    </span>;
}
