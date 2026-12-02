'use client';

import { createContext, useContext, type ReactNode } from 'react';

const SectionOpenedContext = createContext(true);

export function SectionOpenedProvider({ opened, children }: { opened: boolean; children: ReactNode }) {
    return <SectionOpenedContext value={opened}>{children}</SectionOpenedContext>;
}

export function MountOnSectionOpen({ children }: { children: ReactNode }) {
    return useContext(SectionOpenedContext) ? children : null;
}
