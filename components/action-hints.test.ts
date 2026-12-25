import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const HINTS = [
    ['app/settings/zona-pericolo/page.tsx', 'discard.onClick', 'Elimina la copia conservata dell’archivio precedente'],
    ['app/settings/zona-pericolo/page.tsx', 'resetOnboarding}', 'Elimina gli account e richiede una nuova configurazione iniziale'],
    ['components/settings/local-provider-onboarding-panel.tsx', 'activate()', 'Verifica il modello e lo carica in memoria'],
    ['components/settings/local-provider-onboarding-panel.tsx', 'refresh()', 'Rilegge lo stato del collegamento locale'],
    ['components/settings/local-provider-onboarding-panel.tsx', 'cancel()', 'Interrompe l’operazione in corso'],
    ['components/settings/ambulatory-destructive-dialog.tsx', 'verify()', 'Rilegge la sede per sapere se l’operazione è riuscita'],
    ['components/settings/exemption-db-manager.tsx', 'reread())', 'Rilegge le esenzioni installate'],
] as const;

for (const [file, action, hint] of HINTS) test(`${file}: il suggerimento di ${action} descrive la sua azione`, () => {
    const buttons = readFileSync(file, 'utf8').match(/<(?:button|Button) \{\.\.\.tooltipProps[\s\S]*?<\/(?:button|Button)>/gu) ?? [];
    const button = buttons.find(source => source.includes(action));
    assert.ok(button, action);
    assert.ok(button.includes(`tooltipProps("${hint}")`), button.slice(0, 120));
});
