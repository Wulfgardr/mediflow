import type { ReleasedFact } from '../../packages/aip/src/desktop-chat-channel';
import { formatUnitForDisplay, resolveStaticTerminology } from '../terminology';

export function describeDay(days: number) {
    if (days === 0) return 'oggi';
    if (days === -1) return 'ieri';
    if (days === 1) return 'domani';
    return days < 0 ? Math.abs(days) + ' giorni fa' : 'tra ' + days + ' giorni';
}

function quantity(amount: number, unit: string | null) {
    const label = unit === 'ug' ? 'microgrammi' : unit === '[iU]' ? 'UI' : formatUnitForDisplay(unit);
    return String(amount).replace('.', ',') + ' ' + label;
}

export function describeFact(value: ReleasedFact['value']) {
    switch (value.kind) {
        case 'therapy': return `ATC ${value.atc}, ${{ active: 'in corso', stopped: 'sospesa o conclusa', uncertain: 'stato incerto' }[value.status]}${value.dose === null ? '' : ', ' + quantity(value.dose, value.unit)}`;
        case 'diagnosis': return `ICD-11 ${value.icd11}, ${{ present: 'presente', absent: 'assente', uncertain: 'incerta' }[value.status]}`;
        case 'measurement': return `${resolveStaticTerminology('LOINC', value.loinc)?.displayIt ?? value.loinc}, ${quantity(value.value, value.unit)}`;
        case 'checkup': return `Controllo ${{ planned: 'programmato', completed: 'completato', cancelled: 'annullato', uncertain: 'con stato incerto' }[value.status]}`;
    }
}
