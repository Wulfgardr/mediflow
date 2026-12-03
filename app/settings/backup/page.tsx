'use client';

import { useState } from 'react';
import BackupRestoreUI from '@/components/backup-restore-ui';
import BackupSchedulerUI from '@/components/backup-scheduler-ui';
import { Disclosure } from '@/components/disclosure';
import composition from '@/components/settings/backup-composition.module.css';

export default function SettingsBackupPage() {
    const [scheduleOpen, setScheduleOpen] = useState(true);
    const [scheduleEngaged, setScheduleEngaged] = useState(false);
    const [restorePending, setRestorePending] = useState(false);
    const scheduleLeads = scheduleOpen && scheduleEngaged;
    const engageSchedule = () => setScheduleEngaged(true);
    return (
        <section className={composition.page} data-testid="settings-backup-section" aria-labelledby="settings-backup-title">
            <h2 id="settings-backup-title" className={composition.sectionTitle}>Backup</h2>
            <BackupRestoreUI recoveryPrimary={!scheduleLeads} onRestorePendingChange={setRestorePending}>
                <div className={composition.scheduleScope} onFocus={engageSchedule} onChange={engageSchedule}>
                    <Disclosure title="Backup automatici" headingLevel={3} className={composition.schedule}
                        open={scheduleOpen} onOpenChange={setScheduleOpen}>
                        <BackupSchedulerUI primary={scheduleLeads && !restorePending} />
                    </Disclosure>
                </div>
            </BackupRestoreUI>
        </section>
    );
}
