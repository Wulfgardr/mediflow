'use client';

import Link from 'next/link';
import { MoreHorizontal } from 'lucide-react';
import type { RefObject } from 'react';
import { PatientSheetMenu } from './patient-sheet-menu';
import { Button } from '@/components/ui/button';
import { tooltipProps } from '@/lib/ui/tooltip';

type PatientSheetActionsMenuProps = {
    editHref: string;
    canShareFhirFile: boolean;
    onExportFhir: () => void;
    onShareFhir: () => void;
    onReportPdf: () => void;
    reportPending: boolean;
    onSendToCodex?: () => void;
    leadingActions?: readonly { label: string; onSelect: () => void }[];
    triggerRef?: RefObject<HTMLButtonElement | null>;
    onOpen?: () => void;
};

export function PatientSheetActionsMenu({ editHref, canShareFhirFile, onExportFhir, onShareFhir,
    onReportPdf, reportPending, onSendToCodex, leadingActions = [], triggerRef: suppliedRef, onOpen }: PatientSheetActionsMenuProps) {
    return <PatientSheetMenu label="Azioni scheda" triggerRef={suppliedRef} onOpen={onOpen}
        trigger={props => <Button {...props} variant="secondary" aria-label="Azioni" {...tooltipProps('Altre azioni della scheda: modifica, esporta, controlli o archivia')}><MoreHorizontal size={16} aria-hidden="true" /></Button>}>
        {leadingActions.map(action => <button key={action.label} type="button" role="menuitem" tabIndex={-1}
                className="mf-popover-row" onClick={action.onSelect}>{action.label}</button>)}
        <Link href={editHref} role="menuitem" tabIndex={-1} className="mf-popover-row" {...tooltipProps('Modifica anagrafica, recapiti, allergie e diagnosi')}>Modifica</Link>
        <button type="button" role="menuitem" tabIndex={-1} className="mf-popover-row" onClick={onExportFhir} {...tooltipProps('Scarica la scheda in formato clinico standard FHIR')}>Esporta FHIR</button>
        {canShareFhirFile ? <button type="button" role="menuitem" tabIndex={-1} className="mf-popover-row" onClick={onShareFhir} {...tooltipProps('Condividi il file FHIR tramite il sistema')}>Condividi FHIR</button> : null}
        <button type="button" role="menuitem" tabIndex={-1} className="mf-popover-row" disabled={reportPending} onClick={onReportPdf} {...tooltipProps('Genera il riepilogo clinico stampabile in PDF')}>{reportPending ? 'Report PDF in preparazione…' : 'Report PDF'}</button>
        {onSendToCodex ? <button type="button" role="menuitem" tabIndex={-1} className="mf-popover-row" onClick={onSendToCodex} {...tooltipProps('Invia questa scheda a una visita assistita')}>Invia a Codex</button> : null}
        <Link href={`${editHref}#azioni`} role="menuitem" tabIndex={-1} className="mf-popover-row border-t border-[color:var(--lume-rule)] text-[color:var(--lume-signal-critical)]" {...tooltipProps('Apri la sezione di archiviazione in fondo alla scheda')}>Archivia</Link>
    </PatientSheetMenu>;
}
