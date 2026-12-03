'use client';

import dynamic from 'next/dynamic';
import { usePathname } from 'next/navigation';
import type { ReactNode } from 'react';

import { LocalUiRuntimeLease } from '@/components/local-ui-runtime-lease';
import { PluginLocalUiPairing } from '@/components/plugin-local-ui-pairing';
import { RuntimeTwinWorkspace } from '@/components/runtime-twin-workspace';
import { AppRevisionGuard } from '@/components/app-revision-guard';
import { PrivacyProvider } from '@/components/privacy-provider';
import { SecurityProvider, useSecurity } from '@/components/security-provider';
import { ThemeProvider } from '@/components/theme-provider';
import { UIAccessibilityProvider } from '@/components/ui-accessibility-provider';
import { ConfirmProvider } from '@/components/ui/confirm-dialog';
import { ToastProvider } from '@/components/ui/toast-provider';
import { useAnchorEntryTraversal } from '@/lib/hooks/effects/use-anchor-entry-traversal';

const MOCKUP_ROUTE_ALLOWLIST = new Set(['/mockups/kree8', '/mockups/scheda']);

const AgentIncomingRunner = dynamic(() => import('@/components/agent-incoming-runner').then(module => module.AgentIncomingRunner), { ssr: false, loading: () => null });

function SessionAgentIncoming() {
  const { isLocked, unlockCredential, user } = useSecurity();
  return !isLocked && unlockCredential === 'passphrase' && user?.role === 'admin' ? <AgentIncomingRunner /> : null;
}

export function RootRuntimeShell({
  children,
  fingerprint,
}: {
  children: ReactNode;
  fingerprint: string;
}) {
  const pathname = usePathname();
  useAnchorEntryTraversal(pathname);

  /* WUL-UIUX: i mockup non autenticati renderizzano nudi. */
  if (MOCKUP_ROUTE_ALLOWLIST.has(pathname)) {
    return <>{children}</>;
  }

  /* WUL-UIUX: layout fullscreen unico per tutte le route reali. La vecchia
     shell con Sidebar + MobileShellChrome era di fatto codice morto (nessuna route
     la raggiungeva: cockpit, settings e patient coprivano gia tutto) e portava un
     secondo sistema di navigazione divergente con un h1 di brand concorrente.
     Rimossa: il cambio sede rapido vive in /settings/ambulatories. */
  return (
    <>
      <ThemeProvider defaultTheme="system" storageKey="mediflow-theme">
        <AppRevisionGuard fingerprint={fingerprint} />
        <SecurityProvider>
          <SessionAgentIncoming />
          <LocalUiRuntimeLease />
          <PluginLocalUiPairing />
          <UIAccessibilityProvider>
            <PrivacyProvider>
              <ToastProvider>
                <ConfirmProvider>
                  <main className="relative z-10 min-h-screen"><RuntimeTwinWorkspace>{children}</RuntimeTwinWorkspace></main>
                </ConfirmProvider>
              </ToastProvider>
            </PrivacyProvider>
          </UIAccessibilityProvider>
        </SecurityProvider>
      </ThemeProvider>
    </>
  );
}
