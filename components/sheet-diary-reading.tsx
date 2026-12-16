'use client';

import { createContext, useContext } from 'react';
import { useRuntimeTwinFolder } from '@/components/runtime-twin-design';

export const SheetDiaryReadingContext = createContext(false);

export function useSheetDiaryReading(sectionId: string | undefined) {
    const offered = useContext(SheetDiaryReadingContext);
    const folder = useRuntimeTwinFolder();
    return offered && folder === 'quadro' && sectionId === 'diario';
}
