import assert from 'node:assert/strict';
import test from 'node:test';
import {chromium,expect} from '@playwright/test';
import { secureLaunch } from '../e2e/fixtures/secure-browser';
import {build} from 'esbuild';

const origin='http://127.0.0.1:48976';
const entry=`import React from 'react';import {createRoot} from 'react-dom/client';
import {PatientSheetActionsMenu} from './components/patient-sheet-actions-menu';
import {PatientSheetMenu} from './components/patient-sheet-menu';
import {ConfirmProvider,useConfirm} from './components/ui/confirm-dialog';
function DocumentActions(){const confirm=useConfirm();return <PatientSheetMenu label="Conferma documento" trigger={props=><button {...props}>Altro referto sintetico</button>}>
<button role="menuitem" tabIndex={-1} onClick={async()=>{await confirm({title:'Eliminare documento sintetico?',tone:'danger'});}}>Elimina referto sintetico</button>
</PatientSheetMenu>}
window.calls=[];
createRoot(document.getElementById('root')).render(<><PatientSheetActionsMenu editHref="/patients/synthetic/edit" canShareFhirFile={true}
 onExportFhir={()=>window.calls.push('export')} onShareFhir={()=>window.calls.push('share')} onReportPdf={()=>window.calls.push('pdf')} reportPending={false}
 leadingActions={[{label:'Accesso assistente',onSelect:()=>{window.calls.push('assistant');const dialog=document.getElementById('dialog');dialog.hidden=false;dialog.focus();}},{label:'Gestisci checkup',onSelect:()=>window.calls.push('checkup')}]}/>
<PatientSheetMenu label="Azioni documento sintetico" trigger={props=><button {...props}>Altro documento</button>}>
 <button role="menuitem" disabled>Estrazione in corso</button>
 <button role="menuitem" tabIndex={-1}>Prepara sintesi</button>
 <button role="menuitem" tabIndex={-1}>Elimina</button>
 <button role="menuitem" disabled>Non disponibile</button>
</PatientSheetMenu><ConfirmProvider><DocumentActions/></ConfirmProvider></>);`;

test('header actions are an accessible ordered menu with unchanged links and callbacks', {timeout:30000},async t=>{
 assert.ok(process.env.MEDIFLOW_DATA_DIR?.trim());
 const bundle=await build({stdin:{contents:entry,resolveDir:process.cwd(),loader:'tsx'},bundle:true,write:false,outfile:'fixture/bundle.js',platform:'browser',format:'iife',jsx:'automatic',define:{'process.env':'{}','process.env.NODE_ENV':'"production"'}});
 const browser=await chromium.launch(secureLaunch({headless:true}));t.after(()=>browser.close());
 const page=await browser.newPage({viewport:{width:320,height:720}});
 await page.route('**/*',async route=>{
  const path=new URL(route.request().url()).pathname;
  if(path==='/')await route.fulfill({contentType:'text/html',body:'<!doctype html><html lang="it"><body><div id="root"></div><button id="outside">Fuori</button><div id="dialog" role="dialog" aria-label="Destinazione sincrona" tabindex="-1" hidden>Dialogo</div><script src="/bundle.js"></script></body></html>'});
  else if(path==='/bundle.js')await route.fulfill({contentType:'text/javascript',body:bundle.outputFiles.find(f=>f.path.endsWith('.js'))!.text});
  else await route.abort();
 });
 await page.goto(origin);
 const trigger=page.getByRole('button',{name:'Azioni',exact:true});
 await trigger.focus();await page.keyboard.press('ArrowDown');
 const menu=page.getByRole('menu',{name:'Azioni scheda',exact:true});
 await expect(menu).toBeVisible({timeout:1000});
 const names=['Accesso assistente','Gestisci checkup','Modifica','Esporta FHIR','Condividi FHIR','Report PDF','Archivia'];
 await expect(menu.getByRole('menuitem')).toHaveText(names);
 await expect(menu.locator('svg, img, [role="img"]')).toHaveCount(0, {timeout:1000});
 const bounds=await menu.boundingBox();assert.ok(bounds && bounds.x>=0 && bounds.x+bounds.width<=320);
 await expect(menu.getByRole('menuitem').first()).toBeFocused();
 await page.keyboard.press('ArrowUp');await expect(menu.getByRole('menuitem').last()).toBeFocused();
 await page.keyboard.press('Home');await page.keyboard.press('ArrowDown');await expect(menu.getByRole('menuitem').nth(1)).toBeFocused();
 await page.keyboard.press('End');await expect(menu.getByRole('menuitem').last()).toBeFocused();
 await expect(menu.getByRole('menuitem',{name:'Modifica',exact:true})).toHaveAttribute('href','/patients/synthetic/edit');
 await expect(menu.getByRole('menuitem',{name:'Archivia',exact:true})).toHaveAttribute('href','/patients/synthetic/edit#azioni');
 await page.keyboard.press('Escape');await expect(menu).toBeHidden();await expect(trigger).toBeFocused();
 for(const [label,call] of [['Report PDF','pdf'],['Esporta FHIR','export'],['Condividi FHIR','share'],['Accesso assistente','assistant'],['Gestisci checkup','checkup']]){
  await trigger.click();await menu.getByRole('menuitem',{name:label,exact:true}).click();await expect(menu).toBeHidden();
  assert.equal(await page.evaluate(()=> (window as unknown as {calls:string[]}).calls.at(-1)),call);
  if(call==='assistant'){
   await expect(page.getByRole('dialog',{name:'Destinazione sincrona'})).toBeFocused();
   await page.locator('#dialog').evaluate((element:HTMLElement)=>{element.hidden=true;});
  }else await expect(trigger).toBeFocused({timeout:1000});
 }
 await trigger.focus();await page.keyboard.press('ArrowUp');await expect(menu.getByRole('menuitem').last()).toBeFocused();
 await page.keyboard.press('Tab');await expect(menu).toBeHidden();await expect(trigger).toBeFocused();
 await trigger.click();await page.locator('#outside').click();await expect(menu).toBeHidden();
 const documentTrigger=page.getByRole('button',{name:'Altro documento',exact:true});
 await documentTrigger.focus();await page.keyboard.press('ArrowDown');
 const documentMenu=page.getByRole('menu',{name:'Azioni documento sintetico',exact:true});
 await expect(documentMenu.getByRole('menuitem',{name:'Prepara sintesi',exact:true})).toBeFocused();
 await page.keyboard.press('ArrowDown');
 await expect(documentMenu.getByRole('menuitem',{name:'Elimina',exact:true})).toBeFocused();
 await page.keyboard.press('ArrowDown');
 await expect(documentMenu.getByRole('menuitem',{name:'Prepara sintesi',exact:true})).toBeFocused();
 await page.keyboard.press('End');
 await expect(documentMenu.getByRole('menuitem',{name:'Elimina',exact:true})).toBeFocused();
 await page.keyboard.press('Home');
 await expect(documentMenu.getByRole('menuitem',{name:'Prepara sintesi',exact:true})).toBeFocused();
 await page.keyboard.press('Escape');await expect(documentTrigger).toBeFocused();
 await page.keyboard.press('ArrowUp');
 await expect(documentMenu.getByRole('menuitem',{name:'Elimina',exact:true})).toBeFocused();
 await page.keyboard.press('Shift+Tab');await expect(documentMenu).toHaveCount(0);await expect(documentTrigger).toBeFocused();
 await page.keyboard.press('ArrowDown');await expect(documentMenu.getByRole('menuitem',{name:'Prepara sintesi',exact:true})).toBeFocused();
 await page.keyboard.press('Escape');await expect(documentMenu).toHaveCount(0);await expect(documentTrigger).toBeFocused();
 const confirmTrigger=page.getByRole('button',{name:'Altro referto sintetico',exact:true});
 await confirmTrigger.focus();await page.keyboard.press('ArrowUp');await page.keyboard.press('Enter');
 const confirmation=page.getByRole('dialog',{name:'Eliminare documento sintetico?',exact:true});
 await expect(confirmation).toBeVisible();
 await confirmation.getByRole('button',{name:'Annulla',exact:true}).click();
 await expect(confirmation).toHaveCount(0);await expect(confirmTrigger).toBeFocused();
});
