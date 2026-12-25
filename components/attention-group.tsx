
import Link from 'next/link';
import type { ServicePrescriptionItem } from '@/lib/db';
import { Button } from '@/components/ui/button';
import PrivacyBlur from '@/components/privacy-blur';
import { usePrivacyOptional } from '@/components/privacy-provider';
import { ReportAction, type ReportFeedback } from './service-prescription-manager';

import type { OpenLoopGroup, ResultsPendingOpenLoop } from '@/lib/patient-open-loops';
import workspaceStyles from '@/components/kree8/kree8-workspace-shell.module.css';

const ATTENTION_GROUP_CAP = 6;

type AttentionGroupProps = ReportFeedback & {
    group: OpenLoopGroup;
    items: ReadonlyMap<string, ServicePrescriptionItem>;
    onInsertResult: (loop: ResultsPendingOpenLoop) => void;
};

export function AttentionGroup({ group, items, onInsertResult, ...feedback }: AttentionGroupProps) {
    const isPrivacyMode = usePrivacyOptional()?.isPrivacyMode;
    const children = Array.from(items.values()).filter(item => item.prescriptionId === group.prescriptionId).sort((a, b) => a.ordinal - b.ordinal);
    const visibleLoops = group.loops.slice(0, ATTENTION_GROUP_CAP);
    const remaining = group.loops.length - visibleLoops.length;
    const prescribedAt = group.prescribedAt.toLocaleDateString('it-IT');
    const examCount = `${group.loops.length} ${group.loops.length === 1 ? 'esame' : 'esami'} senza risultato`;

    return (
        <section className={workspaceStyles.attentionGroup} aria-label={`Prescrizione del ${prescribedAt}, ${examCount}`}>
            <div className={workspaceStyles.attentionGroupHead}>
                <h3 className={workspaceStyles.attentionGroupTitle}>Prescrizione del {prescribedAt} · {examCount}</h3>
            </div>
            <div>
                {visibleLoops.map(loop => {
                    const item = loop.readOnly ? undefined : items.get(loop.sourceRef.id);
                    const position = children.findIndex(row => row.id === item?.id) + 1;
                    return <div key={loop.sourceRef.id} className={workspaceStyles.attentionRow} data-lume-clinical-state="warning">
                        <span className={workspaceStyles.attentionMarker} aria-hidden="true" />
                        <div>
                            <PrivacyBlur className={workspaceStyles.attentionTitle}>{loop.label}</PrivacyBlur>
                            <span className={workspaceStyles.attentionNote}>atteso da {loop.status.elapsedDays} giorni</span>
                        </div>
                        {item && <div className={workspaceStyles.attentionStatus}>
                            <Button variant="text" onClick={() => onInsertResult(loop)}
                                aria-label={isPrivacyMode ? `Inserisci risultato, voce ${position}, ricetta del ${prescribedAt}` : `Inserisci risultato per ${loop.label}, voce ${position}, ricetta del ${prescribedAt}`}>Inserisci risultato</Button>
                            <ReportAction item={item} position={position} prescribedAt={group.prescribedAt} {...feedback} />
                        </div>}
                    </div>;
                })}
            </div>
            {remaining > 0 ? (
                <Link href="#prestazioni" className={workspaceStyles.attentionMore}>+{remaining} altri esami</Link>
            ) : null}
        </section>
    );
}
