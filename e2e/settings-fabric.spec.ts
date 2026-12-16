import { expect, test } from '@playwright/test';
import { openUnlockedDocument, bootstrapUnlockedSession, assertNoHorizontalOverflow } from './utils';

test('Fabric settings renders the read-only venue and capability registry', async ({ page }, info) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await openUnlockedDocument(page, '/settings/intelligenza');
  await expect(page).toHaveURL(/\/settings\/intelligenza$/);

  const surface = page.getByTestId('intelligence-technical-details');
  await expect(surface).toBeVisible();
  const functions = page.getByTestId('function-status-panel');
  await expect(functions).toHaveCount(0);
  await page.getByText('Dettagli tecnici: fornitori, sedi di esecuzione, uscite e registro', { exact: true }).click();
  await expect(functions).toContainText('Configurazione letta il');
  await expect(functions.getByTestId('function-state-document_ocr')).toContainText('Apple Vision');
  await expect(page.getByTestId('fabric-loading-state')).toHaveCount(0);
  await expect(page.getByTestId('fabric-error-state')).toHaveCount(0);

  const providers = page.getByTestId('fabric-provider-section');
  await expect(providers).toBeVisible();
  for (const provider of ['ollama', 'openai', 'anthropic']) {
    await expect(page.getByTestId(`fabric-provider-${provider}`)).toBeVisible();
  }
  await expect(providers).toContainText('Dichiarato');
  await expect(providers).toContainText('Effettivo');
  await expect(page.getByTestId('fabric-provider-ollama')).toContainText('Ollama');
  await expect(page.getByTestId('fabric-provider-athena_mlx')).toHaveCount(0);
  await expect(providers).not.toContainText('ATHENA');
  await expect(page.getByTestId('fabric-provider-ollama')).toContainText('Solo proposte su questo Mac');
  for (const [provider, app] of [['openai', 'ChatGPT'], ['anthropic', 'Claude']]) {
    const row = page.getByTestId(`fabric-provider-${provider}`);
    await expect(row).toContainText('Esecuzione disabilitata nel registro');
    await expect(row).toContainText(`L’abbonamento a ${app} non include l’accesso alle API`);
  }
  await expect(providers).toContainText('Solo la ricevuta della singola operazione');
  await expect(providers).not.toContainText(/available_unqualified|[Rr]eadiness|[Ll]ifecycle|[Rr]untime|receipt/);
  await expect(providers).not.toContainText(/actorRef|receiptRef|hostTimestamp|endpoint|token|segreto|\bOCR\b/i);
  await expect(providers.locator('form, input, select, textarea, button, a, [role="switch"], [contenteditable="true"]')).toHaveCount(0);

  for (const venue of ['local_process', 'home_base', 'on_device', 'cloud']) {
    await expect(page.getByTestId(`fabric-venue-${venue}`)).toBeVisible();
  }
  await expect(surface).toContainText('Questo Mac');
  await expect(surface).toContainText('Postazione principale');
  await expect(surface).toContainText('Sul dispositivo');
  await expect(surface).toContainText('Fuori dalla postazione');
  await expect(surface).toContainText('la richiesta viene rifiutata');

  await expect(page.getByTestId('fabric-capability-patient_insight')).toBeVisible();
  await expect(page.getByTestId('fabric-capability-icd_lookup')).toBeVisible();
  await expect(page.getByTestId('fabric-group-generative')).toBeVisible();
  await expect(page.getByTestId('fabric-group-deterministic')).toBeVisible();
  await expect(page.getByTestId('fabric-egress-section')).toContainText('Uscita esterna chiusa');

  for (const capability of ['patient_insight', 'smart_import', 'document_synthesis']) {
    await expect(page.getByTestId(`fabric-availability-${capability}`)).toContainText('Solo proposta');
  }
  await expect(page.getByTestId('fabric-availability-treatment_reasoning')).toContainText('Non disponibile');
  await expect(page.getByTestId('fabric-availability-icd_lookup')).toContainText('Disponibile nell’app');
  await expect(page.getByTestId('fabric-availability-ocr')).toContainText('Non disponibile');
  await expect(page.getByTestId('fabric-capability-ocr')).toContainText('Nessuna sede: funzione non eseguibile');
  await expect(page.getByTestId('fabric-capability-ocr')).toContainText('percorso documentale separato');

  const registry = page.getByTestId('fabric-capability-registry');
  await expect(registry).not.toContainText('consumer_login');
  await expect(registry).not.toContainText('API key');
  await expect(registry).not.toContainText('OAuth');

  await expect(surface.locator('form')).toHaveCount(0);
  await expect(surface.locator('input, select, textarea, [role="switch"], [contenteditable="true"]')).toHaveCount(0);
  await expect(functions.getByRole('button', { name: 'Rileggi stato', exact: true })).toBeVisible();

  await providers.screenshot({ path: info.outputPath('fornitori.png'), animations: 'disabled' });
  await page.getByTestId('fabric-egress-section').screenshot({
    path: info.outputPath('uscita.png'),
    animations: 'disabled',
  });
  await page.getByTestId('fabric-capability-registry').screenshot({
    path: info.outputPath('registro.png'),
    animations: 'disabled',
  });
  await page.setViewportSize({ width: 390, height: 844 });
  await assertNoHorizontalOverflow(page, [{ label: 'fornitori', selector: '[data-testid="fabric-provider-section"]' }]);
  await providers.screenshot({ path: info.outputPath('fornitori-telefono.png'), animations: 'disabled' });
});

test('/settings/ai porta alla pagina Intelligenza e riservatezza', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await openUnlockedDocument(page, '/settings/ai');
  await expect(page).toHaveURL(/\/settings\/intelligenza$/);
  await expect(page.getByTestId('settings-intelligence-section')).toBeVisible();
});

test('Models settings scopes Ollama roles and no longer mentions ATHENA', async ({ page }) => {
  await bootstrapUnlockedSession(page, process.env.E2E_PIN || '1234');
  await openUnlockedDocument(page, '/settings/ai/modelli');

  const surface = page.getByTestId('settings-ai-models-section');
  await expect(surface).toBeVisible();
  await expect(surface).toContainText('Sintesi e organizzazione');
  await expect(surface).toContainText('Ragionamento testuale');
  await expect(surface).not.toContainText('ATHENA');
  await expect(surface).toContainText('La presenza in elenco non abilita le funzioni cliniche.');
  await expect(surface).not.toContainText('Ollama è l’unico provider supportato');
  await expect(surface).not.toContainText('Ollama è l\'unico provider supportato');
});
