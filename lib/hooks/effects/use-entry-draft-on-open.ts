'use client';

import { useEffect, useState } from 'react';
import { useSecurity } from '@/components/security-provider';
import { hasEntryDraft } from '@/hooks/use-entry-local-draft';

export function useEntryDraftOnOpen(patientId: string) {
    const userId = useSecurity().user?.id;
    const [open, setOpen] = useState(false);
    useEffect(() => {
        setOpen(Boolean(userId && ['', '#quadro'].includes(window.location.hash) && hasEntryDraft(userId, patientId)));
    }, [userId, patientId]);
    return [open, setOpen] as const;
}
