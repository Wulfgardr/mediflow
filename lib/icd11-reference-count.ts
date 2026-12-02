export type Icd11ReferenceCountSource = {
    plainCount: number;
    encryptedLists: string[];
};

export function countIcd11WithoutReferences(value: unknown): number {
    if (typeof value === 'string') {
        try { value = JSON.parse(value); } catch { throw new Error('Lista diagnosi illeggibile.'); }
    }
    if (!Array.isArray(value)) throw new Error('Lista diagnosi illeggibile.');
    let count = 0;
    for (const diagnosis of value) {
        if (typeof diagnosis?.system !== 'string') throw new Error('Sistema diagnostico illeggibile.');
        if (diagnosis.system === 'ICD-11' && !diagnosis.canonicalUri?.trim() && !diagnosis.reference?.releaseId?.trim()) count++;
    }
    return count;
}
