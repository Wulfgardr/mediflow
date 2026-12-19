'use client';

import {useEffect,useRef,useState,type ReactNode,type CSSProperties} from 'react';
import {PatientSheetActionsMenu} from './patient-sheet-actions-menu';
import dynamic from 'next/dynamic';
import {Button} from './ui/button';
import styles from './patient-header.module.css';
import { tooltipProps } from '@/lib/ui/tooltip';

const PatientProfileAccessAction=dynamic(()=>import('./patient-profile-access-action').then(module=>module.PatientProfileAccessAction), { loading: () => null });
const IntelligentHostCheckupAction=dynamic(()=>import('./intelligent-host-checkup-action').then(module=>module.IntelligentHostCheckupAction), { loading: () => null });

type PersistentPanel='assistant'|'checkup';

type Props = {
    patientId: string;
    ambulatoryId: string | null;
    patientLabel: string;
    checkups: readonly {id:string;title:string;status?:string;version?:number}[];
    editHref: string;
    canShareFhirFile: boolean;
    onExportFhir: () => void;
    onShareFhir: () => void;
    onReportPdf: () => void;
    desktopChat?: ReactNode;
    onSendToCodex?: () => void;
};

export function PatientHeaderActions({patientId,ambulatoryId,patientLabel,checkups,desktopChat,...actions}:Props) {
    const [panel,setPanel]=useState<PersistentPanel|'desktop'|null>(null);
    const [mountedPanels,setMountedPanels]=useState<readonly PersistentPanel[]>([]);
    if(panel&&panel!=='desktop'&&!mountedPanels.includes(panel))setMountedPanels([...mountedPanels,panel]);
    const [position,setPosition]=useState<CSSProperties>();
    const triggerRef=useRef<HTMLButtonElement>(null);
    const rootRef=useRef<HTMLDivElement>(null);
    useEffect(()=>{
        if(!panel)return;
        const updatePosition=()=>{
            const root=rootRef.current;
            if(!root)return;
            const anchor=root.getBoundingClientRect();
            const header=root.closest('header')?.getBoundingClientRect();
            const top=Math.max(16,(header?.bottom ?? anchor.bottom)+8);
            const width=Math.min(352,window.innerWidth-32);
            setPosition({
                '--patient-panel-top': `${top}px`,
                '--patient-panel-left': `${Math.max(16,Math.min(anchor.right-width,window.innerWidth-width-16))}px`,
            } as CSSProperties);
        };
        updatePosition();
        window.addEventListener('resize',updatePosition);
        window.addEventListener('scroll',updatePosition,true);
        const current=rootRef.current?.querySelector<HTMLElement>('[role="dialog"]:not([hidden])');
        if(!current?.contains(document.activeElement))current?.focus();
        const closeOutside=(event:PointerEvent)=>{
            if(!rootRef.current?.contains(event.target as Node))setPanel(null);
        };
        document.addEventListener('pointerdown',closeOutside);
        return ()=>{
            document.removeEventListener('pointerdown',closeOutside);
            window.removeEventListener('resize',updatePosition);
            window.removeEventListener('scroll',updatePosition,true);
        };
    },[panel]);
    const close=()=>{setPanel(null);triggerRef.current?.focus();};
    return <div ref={rootRef} className={styles.panels} onKeyDown={event=>{
        if(panel&&event.key==='Escape'){event.preventDefault();event.stopPropagation();close();}
    }}>
        <PatientSheetActionsMenu {...actions} triggerRef={triggerRef} onOpen={()=>setPanel(null)} leadingActions={[
            {label:'Accesso assistente',onSelect:()=>setPanel('assistant')},
            ...(desktopChat ? [{label:'Collega questa chat',onSelect:()=>setPanel('desktop')}] : []),
            {label:'Gestisci checkup',onSelect:()=>setPanel('checkup')},
        ]}/>
        {panel ? <button type="button" tabIndex={-1} aria-label="Chiudi pannello azioni" style={position} className={styles.panelBackdrop} onClick={close}/> : null}
        <div style={position} role="dialog" aria-label="Accesso assistente" tabIndex={-1} hidden={panel!=='assistant'} className={`mf-popover ${styles.panel} print:hidden`}>
            <h2 className={styles.panelTitle}>Accesso assistente</h2>
            {mountedPanels.includes('assistant') ? <PatientProfileAccessAction patientId={patientId} ambulatoryId={ambulatoryId} patientLabel={patientLabel} embedded/> : null}
            <Button {...tooltipProps('Chiude il pannello', 'Esc')} variant="text" onClick={close}>Chiudi</Button>
        </div>
        {panel === 'desktop' && <div style={position} role="dialog" aria-label="Collega questa chat" tabIndex={-1} className={`mf-popover ${styles.panel} print:hidden`}>
            <h2 className={styles.panelTitle}>Collega questa chat</h2>{desktopChat}
            <Button {...tooltipProps('Chiude il pannello senza collegare', 'Esc')} variant="text" onClick={close}>Chiudi il collegamento</Button>
        </div>}
        <div style={position} role="dialog" aria-label="Gestisci checkup" tabIndex={-1} hidden={panel!=='checkup'} className={`mf-popover ${styles.panel} print:hidden`}>
            <h2 className={styles.panelTitle}>Gestisci checkup</h2>
            {mountedPanels.includes('checkup') ? <IntelligentHostCheckupAction patientId={patientId} ambulatoryId={ambulatoryId} checkups={checkups} embedded/> : null}
            <Button {...tooltipProps('Chiude il pannello', 'Esc')} variant="text" onClick={close}>Chiudi</Button>
        </div>
    </div>;
}
