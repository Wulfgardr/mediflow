export const therapyCases = [
    ['senza dose', '5 mg', '', 'active', '', 'same'],
    ['dose breve', '5 mg una compressa al mattino', '5 mg', 'active', '', 'same'],
    ['frequenza omessa', '5 mg/die', '5 mg', 'active', '', 'same'],
    ['storico', '5 mg', '5 mg', 'active', 'suspended', 'same'],
    ['dose diversa', '2,5 mg', '5 mg', 'active', '', 'update'],
    ['frequenza aggiunta', '5 mg', '5 mg una cp mattina e sera', 'active', '', 'update'],
    ['ripresa', '5 mg', '5 mg', 'suspended', '', 'update'],
    ['ripresa senza dose', '5 mg/die', '', 'suspended', '', 'update'],
    ['due attive', '10 mg', '5 mg', 'active', 'active', 'blocked'],
    ['una equivalente fra due', '5 mg', '5 mg', 'active', 'active', 'same'],
    ['unità diversa', '5 mg', '5 g', 'active', '', 'update'],
    ['concentrazione diversa', '5 mg/ml', '5 mg', 'active', '', 'update'],
] as const;
