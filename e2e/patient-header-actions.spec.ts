import {expect,test,type Page} from '@playwright/test';
import { bootstrapUnlockedSession, openPatientSection, openUnlockedDocument } from './utils';
import { expectHeaderCommands, voiceServiceDeclared } from './patient-header-commands';

async function openSyntheticPatientSheet(page:Page,viewport:{width:number;height:number},theme:string,lastName:string){
 await page.setViewportSize(viewport);
 await bootstrapUnlockedSession(page,process.env.E2E_PIN||'1234');
 const id=await page.evaluate(async lastName=>{
  const response=await fetch('/api/patients',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({firstName:'Qax',lastName,taxCode:`HEADER-SYNTHETIC-${crypto.randomUUID()}`,birthDate:'1980-12-31T00:00:00Z'})});
  if(!response.ok)throw new Error(`fixture: ${response.status}`);
  return (await response.json()).id as string;
 },lastName);
 await openUnlockedDocument(page, `/patients/${id}/modules`);
 await page.evaluate(theme=>{document.documentElement.classList.toggle('dark',theme==='grafite');document.documentElement.classList.toggle('light',theme==='giorno');},theme);
 return id;
}

for (const width of [1440, 390]) for (const theme of ['giorno', 'grafite']) test(`patient header opens prescriptions, exposes its actions and hands priority to a form ${theme} ${width}`,async({page},testInfo)=>{
 const id=await openSyntheticPatientSheet(page,{width,height:960},theme,'Testata sintetica');
 const header=page.getByTestId('lume-scheda-header');
 const checkPanel=async(name:string)=>{
  const panel=page.getByRole('dialog',{name,exact:true});
  await expect(panel).toBeFocused();
  const panelBox=await panel.boundingBox(), headerBox=await header.boundingBox();
  expect(panelBox).not.toBeNull();expect(headerBox).not.toBeNull();
  expect(panelBox!.y).toBeGreaterThanOrEqual(headerBox!.y+headerBox!.height);
  expect(panelBox!.x).toBeGreaterThanOrEqual(0);expect(panelBox!.x+panelBox!.width).toBeLessThanOrEqual(width);
  expect(panelBox!.y+panelBox!.height).toBeLessThanOrEqual(960);
  for(const control of await header.locator('a:visible,button:visible').all()){
   if(await control.evaluate(el=>Boolean(el.closest('[role=dialog]'))))continue;
   if(await control.getAttribute('aria-label')==='Chiudi pannello azioni')continue;
   expect(await control.evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));})).toBe(true);
  }
 };
 await expect(header.getByRole('link',{name:'Nuova voce',exact:true})).toHaveCount(0);
 await expect(page.getByTestId('entry-surface-rest').getByRole('textbox',{name:'Scrivi la visita',exact:true})).toBeVisible();
 await expectHeaderCommands(header,voiceServiceDeclared());
 const prescribe = header.getByRole('button', { name: 'Prescrivi', exact: true });
 await prescribe.focus();
 await page.keyboard.press('Enter');
 const prescriptions = page.getByRole('menu', { name: 'Prescrivi', exact: true });
 await expect(prescriptions.getByRole('menuitem', { name: 'Prescrizione di una prestazione' })).toHaveAttribute('href', '#prestazioni');
 await page.keyboard.press('Escape');
 await expect(prescriptions).toBeHidden();
 await expect(prescribe).toBeFocused();
 const trigger=header.getByRole('button',{name:'Azioni',exact:true});
 await trigger.focus();await page.keyboard.press('ArrowDown');
 const menu=page.getByRole('menu',{name:'Azioni scheda',exact:true});
 await expect(menu).toBeVisible();
 const canShareFile=await page.evaluate(()=>typeof navigator.canShare==='function'&&navigator.canShare({files:[new File(['{}'],'probe.json',{type:'application/json'})]}));
 const names=['Accesso assistente','Collega questa chat','Gestisci checkup','Modifica','Esporta FHIR',...(canShareFile?['Condividi FHIR']:[]),'Report PDF','Invia a Codex','Archivia'];
 await expect(menu.getByRole('menuitem')).toHaveText(names);
 await expect(menu.locator('svg, img, [role="img"]')).toHaveCount(0);
 await expect(menu.getByRole('menuitem',{name:'Accesso assistente',exact:true})).toBeFocused();
 await page.keyboard.press('ArrowUp');await expect(menu.getByRole('menuitem',{name:'Archivia',exact:true})).toBeFocused();
 await page.keyboard.press('Home');await page.keyboard.press('ArrowDown');
 await expect(menu.getByRole('menuitem',{name:'Collega questa chat',exact:true})).toBeFocused();
 await page.keyboard.press('ArrowDown');
 await expect(menu.getByRole('menuitem',{name:'Gestisci checkup',exact:true})).toBeFocused();
 await page.keyboard.press('Escape');await expect(menu).toBeHidden();await expect(trigger).toBeFocused();
 await trigger.click();await menu.getByRole('menuitem',{name:'Accesso assistente',exact:true}).click();
 await checkPanel('Accesso assistente');
 await expect(page.getByLabel('Dati consentiti')).toHaveValue('none');
 await expect(page.getByRole('button',{name:'Conferma e attiva assistente',exact:true})).toBeVisible();
 const assistant = page.getByRole('dialog', { name: 'Accesso assistente', exact: true });
 const allowedData = assistant.getByLabel('Dati consentiti');
 const noteDisclosure = assistant.getByText('La chat collegata può leggere nelle note i nomi di chi non è in anagrafica.', { exact: true });
 await expect(noteDisclosure).toBeHidden();
 for (const projection of ['profile', 'notes']) {
  await allowedData.selectOption(projection);
  if (projection === 'profile') await assistant.screenshot({ path: testInfo.outputPath('consenso-chat.png'), animations: 'disabled' });
  await expect(noteDisclosure).toBeVisible();
 }
 await page.keyboard.press('Escape');await expect(trigger).toBeFocused();
 await trigger.click();await menu.getByRole('menuitem',{name:'Gestisci checkup',exact:true}).click();
 await checkPanel('Gestisci checkup');
 const steps=page.getByRole('list',{name:'Passi per gestire il checkup'});
 await expect(steps.getByRole('listitem')).toHaveCount(3);
 await expect(page.getByRole('button',{name:'Revoca definitivamente la gestione',exact:true})).toHaveClass(/mf-button-destructive/);
 await expect(page.getByRole('button',{name:'Abilita gestione checkup',exact:true})).toHaveAccessibleDescription('Inserisci il PIN per abilitare o revocare la gestione.');
 await expect(page.getByLabel('Reinserisci il PIN per autorizzare')).toBeVisible();
 await expect(page.getByRole('button',{name:'Abilita gestione checkup',exact:true})).toBeDisabled();
 await page.keyboard.press('Escape');
 await trigger.click();await expect(menu.getByRole('menuitem',{name:'Modifica',exact:true})).toHaveAttribute('href',`/patients/${id}/edit`);
 await expect(menu.getByRole('menuitem',{name:'Archivia',exact:true})).toHaveAttribute('href',`/patients/${id}/edit#azioni`);
 await menu.getByRole('menuitem',{name:'Esporta FHIR',exact:true}).click();
 await expect(page.getByRole('dialog')).toContainText('Esporta FHIR');
 await page.getByRole('dialog').getByRole('button',{name:/Annulla|Chiudi/}).first().click();
 await openPatientSection(page,'terapie');await page.locator('#terapie').getByRole('button',{name:'Nuova terapia',exact:true}).click();
 await expect(header.locator('.mf-button-primary')).toHaveCount(0);
 await page.locator('#terapie').getByRole('button',{name:'Annulla',exact:true}).click();
 await expect(header.locator('.mf-button-primary')).toHaveCount(0);
 await expect(page.getByTestId('entry-surface-rest')).toBeVisible();
});

for (const width of [1280, 1440, 768, 390]) for (const theme of ['giorno', 'grafite']) test(`patient header menu reaches Modifica above the view sections ${theme} ${width}x720`,async({page},testInfo)=>{
 const id=await openSyntheticPatientSheet(page,{width,height:720},theme,'Menu sintetica');
 const header=page.getByTestId('lume-scheda-header');
 await header.getByRole('button',{name:'Azioni',exact:true}).click();
 const menu=page.getByRole('menu',{name:'Azioni scheda',exact:true});
 await expect(menu).toBeVisible();
 await page.screenshot({path:testInfo.outputPath(`menu-azioni-${theme}-${width}.png`),animations:'disabled'});
 for(const item of await menu.getByRole('menuitem').all()){
  await expect(item).toBeInViewport({ratio:1});
  expect(await item.evaluate(el=>{const r=el.getBoundingClientRect();return el.contains(document.elementFromPoint(r.x+r.width/2,r.y+r.height/2));}),await item.innerText()).toBe(true);
 }
 await menu.getByRole('menuitem',{name:'Modifica',exact:true}).click({timeout:5_000});
 await expect(page).toHaveURL(new RegExp(`/patients/${id}/edit$`));
 await expect(page.getByRole('button',{name:'Aggiorna scheda',exact:true})).toBeVisible();
});
