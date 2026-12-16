import { useLayoutEffect, useRef } from 'react';

export function usePatientHandoffRequest(patientId: string | null | undefined) {
    const pending = useRef<AbortController | null>(null);
    useLayoutEffect(() => () => pending.current?.abort(), [patientId]);
    return pending;
}
