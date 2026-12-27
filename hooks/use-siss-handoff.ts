'use client';

import { useState } from 'react';
import { copyToClipboard } from '@/lib/clipboard';
import { usePatientHandoffRequest } from '@/lib/hooks/effects/use-patient-handoff-request';
import { useToast } from '@/components/ui/toast-provider';
import { db } from '@/lib/db';
import { completeSissPortalHandoff, isAllowedSissHandoffUrl, prepareSissPortalWindow } from '@/lib/siss';
import type { SissAction } from '@/lib/siss-actions';
import { getSissActionDescriptor } from '@/lib/siss-catalog';
import { isSissPatientContextHandoffResult } from '@/lib/siss-patient-context-shared';

export type SissHandoffFeedback = {
    kind: 'success' | 'warning' | 'error';
    message: string;
    correlationId?: string;
};

function readHandoff(value: unknown, action: SissAction) {
    if (!isSissPatientContextHandoffResult(value) || value.action !== action || value.mode !== 'portal-handoff') return null;
    const descriptor = getSissActionDescriptor(action);
    if (value.handoffUrl !== descriptor.url || !isAllowedSissHandoffUrl(value.handoffUrl)) return null;
    const clip = value.clipboardText;
    if (descriptor.requiresFiscalCode ? !clip?.trim() : clip !== null) return null;
    return { handoffUrl: value.handoffUrl, clipboardText: clip, correlationId: value.correlationId };
}

export function useSissHandoff({ patientId }: { patientId: string | null | undefined }) {
    const { showToast } = useToast();
    const [activeAction, setActiveAction] = useState<SissAction | null>(null);
    const [feedback, setFeedback] = useState<SissHandoffFeedback | null>(null);
    const pendingRef = usePatientHandoffRequest(patientId);
    const copyingRef = usePatientHandoffRequest(patientId);
    const [previousId, setPreviousId] = useState(patientId);
    if (previousId !== patientId) {
        setPreviousId(patientId);
        setFeedback(null);
    }

    async function launch(action: SissAction) {
        if (activeAction || pendingRef.current || !patientId) return;
        const descriptor = getSissActionDescriptor(action);
        const controller = new AbortController();
        pendingRef.current = controller;
        setActiveAction(action);
        setFeedback(null);
        let popupWindow: Window | null = null;
        let correlationId: string | undefined;
        function report(kind: SissHandoffFeedback['kind'], message: string) {
            if (controller.signal.aborted) return;
            setFeedback({ kind, message, ...(correlationId ? { correlationId } : {}) });
            showToast({ tone: kind, title: kind === 'error' ? descriptor.label : descriptor.openedTitle, description: message });
        }
        try {
            popupWindow = prepareSissPortalWindow();
            if (!popupWindow) return report('error', 'Il browser ha bloccato l’apertura. Consenti i popup e riprova.');
            const response = await fetch('/api/siss/context', {
                method: 'POST', headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ patientId, action }), signal: controller.signal,
            });
            const payload: unknown = await response.json();
            if (payload && typeof payload === 'object' && 'correlationId' in payload && typeof payload.correlationId === 'string') {
                correlationId = payload.correlationId;
            }
            const handoff = readHandoff(payload, action);
            if (!response.ok || !handoff || controller.signal.aborted) {
                popupWindow.close();
                return report('error', 'Passaggio al portale non disponibile. Verifica i dati del paziente e riprova.');
            }
            const result = await completeSissPortalHandoff({ ...handoff, popupWindow, signal: controller.signal });
            if (controller.signal.aborted) return;
            if (!result.opened) {
                popupWindow.close();
                return report('error', result.message);
            }
            if (result.success) report('success', descriptor.handoffMessage);
            else report('warning', 'Copia negli appunti non riuscita: usa Copia CF dall’intestazione.');
            try {
                const now = new Date();
                await db.sissHandoffs.add({
                    id: crypto.randomUUID(), patientId, action, moduleLabel: descriptor.label, reason: 'Portale regionale aperto dalla scheda paziente.',
                    startedAt: now, outcome: 'started', correlationId: handoff.correlationId, createdAt: now, updatedAt: now,
                });
            } catch (error) {
                console.warn('[SISS] Diario locale', error instanceof DOMException ? error.code : 'write-failed');
                report('warning', 'Portale aperto, passaggio non registrato nel diario locale.');
            }
        } catch (error) {
            popupWindow?.close();
            report('error', error instanceof SyntaxError ? 'Risposta del portale non valida.' : 'Apertura del portale non riuscita. Riprova.');
        } finally {
            pendingRef.current = null;
            setActiveAction(null);
        }
    }

    async function copyField({ label, value }: { label: string; value: string }) {
        copyingRef.current?.abort();
        const controller = new AbortController();
        copyingRef.current = controller;
        const copied = await copyToClipboard(value, controller.signal);
        if (!controller.signal.aborted) showToast({ tone: copied ? 'success' : 'error', title: copied ? 'Copiato negli appunti' : 'Copia non riuscita', description: label });
    }

    return { launch, activeAction, feedback, copyField, clearFeedback: () => setFeedback(null) };
}
