'use client';

import { createContext, useContext, type ReactNode } from 'react';

const SectionOpenedContext = createContext(true);

export function SectionOpenedProvider({ opened, children }: { opened: boolean; children: ReactNode }) {
    return <SectionOpenedContext value={opened}>{children}</SectionOpenedContext>;
}

export function MountOnSectionOpen({ anchors = [], children }: { anchors?: readonly string[]; children: ReactNode }) {
    if (useContext(SectionOpenedContext)) return children;
    return anchors.length > 0 ? <span hidden data-deferred-anchors={anchors.join(' ')} /> : null;
}
