
import Link from 'next/link';
import type { ServicePrescriptionItem } from '@/lib/db';
import { ReportAction } from './service-prescription-manager';

import type { OpenLoopGroup, ResultsPendingOpenLoop } from '@/lib/patient-open-loops';
import workspaceStyles from '@/components/kree8/kree8-workspace-shell.module.css';

const ATTENTION_GROUP_CAP = 6;

type AttentionGroupProps = {
    group: OpenLoopGroup;
    items: ReadonlyMap<string, ServicePrescriptionItem>;
    onReceived: (id: string) => void;
    onInsertResult: (loop: ResultsPendingOpenLoop) => void;
};

export function AttentionGroup({ group, items, onReceived, onInsertResult }: AttentionGroupProps) {
    const visibleLoops = group.loops.slice(0, ATTENTION_GROUP_CAP);
    const remaining = group.loops.length - visibleLoops.length;
    const prescribedAt = group.prescribedAt.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' });
    const examCount = `${group.loops.length} ${group.loops.length === 1 ? 'esame' : 'esami'} senza risultato`;

    return (
        <section className={workspaceStyles.attentionGroup} aria-label={`Prescrizione del ${prescribedAt}, ${examCount}`}>
            <div className={workspaceStyles.attentionGroupHead}>
                <h3 className={workspaceStyles.attentionGroupTitle}>Prescrizione del {prescribedAt} · {examCount}</h3>
            </div>
            <div>
                {visibleLoops.map(loop => {
                    const item = loop.readOnly ? undefined : items.get(loop.sourceRef.id);
                    return <div key={loop.sourceRef.id} className={workspaceStyles.attentionRow} data-lume-clinical-state="warning">
                        <span className={workspaceStyles.attentionMarker} aria-hidden="true" />
                        <div>
                            {item ? <button type="button" className={workspaceStyles.attentionAction}
                                aria-label={`${loop.label}: inserisci risultato`} onClick={() => onInsertResult(loop)}>{loop.label}</button>
                                : <span className={workspaceStyles.attentionTitle}>{loop.label}</span>}
                            <span className={workspaceStyles.attentionNote}>atteso da {loop.status.elapsedDays} giorni</span>
                        </div>
                        {item && <div className={workspaceStyles.attentionStatus} style={{ whiteSpace: 'normal' }}><ReportAction item={item} onReceived={onReceived} /></div>}
                    </div>;
                })}
            </div>
            {remaining > 0 ? (
                <Link href="#prestazioni" className={workspaceStyles.attentionMore}>+{remaining} altri esami</Link>
            ) : null}
        </section>
    );
}
