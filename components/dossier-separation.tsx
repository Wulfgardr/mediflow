'use client';

import { tooltipProps } from '@/lib/ui/tooltip';
import dynamic from 'next/dynamic';
import { useState } from 'react';
import PrivacyBlur from './privacy-blur';
import { DOSSIER_ADMISSION_LABEL, type DossierAdmission } from '@/lib/domain/documents/dossier-admission';

const DocumentViewer = dynamic(() => import('./document-viewer'), { loading: () => null });

type ParentPreview = { file: Blob; fileName: string; signal: AbortSignal };

export function DossierSeparation({ admission, disabled, onConfirm, onOpenParent }: {
    admission: Exclude<DossierAdmission, { status: 'admitted' }>;
    disabled: boolean;
    onConfirm?: () => void;
    onOpenParent?: () => Promise<ParentPreview>;
}) {
    const [preview, setPreview] = useState<ParentPreview | 'loading' | 'failed' | null>(null);
    const openParent = async () => {
        if (!onOpenParent) return;
        setPreview('loading');
        try { setPreview(await onOpenParent()); }
        catch { setPreview('failed'); }
    };
    if (admission.code !== 'separation_required' || !onConfirm) {
        const code = admission.code === 'separation_required' ? 'separate_originals_required' : admission.code;
        return <p>{DOSSIER_ADMISSION_LABEL[code]}</p>;
    }
    return <details>
        <summary>Separa per assistito</summary>
        <p>{DOSSIER_ADMISSION_LABEL.separation_required}</p>
        <ul>
            {admission.assignments.map(({ patientCode, pages }) => <li key={patientCode}>
                {pages.length === 1 ? 'Pagina' : 'Pagine'} {pages.join(', ')} · <PrivacyBlur>{patientCode}</PrivacyBlur>
            </li>)}
        </ul>
        {onOpenParent ? <button {...tooltipProps("Controlla le pagine prima di separarle")} type="button" className="mf-button-secondary" disabled={disabled || preview === 'loading'}
            onClick={() => void openParent()}>Apri il PDF originale</button> : null}
        {preview === 'failed' ? <p role="status">PDF non disponibile. Rileggi la cartella.</p> : null}
        {preview && typeof preview === 'object' && !preview.signal.aborted
            ? <DocumentViewer {...preview} onClose={() => setPreview(null)} /> : null}
        <button {...tooltipProps("Applica la suddivisione verificata")} type="button" className="mf-button-secondary" disabled={disabled} onClick={onConfirm}>Conferma la separazione</button>
    </details>;
}
