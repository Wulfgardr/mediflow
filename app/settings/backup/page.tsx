'use client';

import { useState } from 'react';
import BackupRestoreUI from '@/components/backup-restore-ui';
import BackupSchedulerUI from '@/components/backup-scheduler-ui';
import { Disclosure } from '@/components/disclosure';
import composition from '@/components/settings/backup-composition.module.css';
import lume from '@/components/settings/settings-lume.module.css';

export default function SettingsBackupPage() {
    const [scheduleOpen, setScheduleOpen] = useState(true);
    const [scheduleEngaged, setScheduleEngaged] = useState(false);
    const [restorePending, setRestorePending] = useState(false);
    const scheduleLeads = scheduleOpen && scheduleEngaged;
    const engageSchedule = () => setScheduleEngaged(true);
    return (
        <section className={lume.page} data-testid="settings-backup-section">
            <BackupRestoreUI recoveryPrimary={!scheduleLeads} onRestorePendingChange={setRestorePending}>
                <div className={composition.scheduleScope} onFocus={engageSchedule} onChange={engageSchedule}>
                    <Disclosure title="Backup automatici" headingLevel={2} className={composition.schedule}
                        open={scheduleOpen} onOpenChange={setScheduleOpen}>
                        <BackupSchedulerUI primary={scheduleLeads && !restorePending} />
                    </Disclosure>
                </div>
            </BackupRestoreUI>
        </section>
    );
}
