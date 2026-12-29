export function diaryVersions(patientId: string, rows: readonly { id: string; version?: number | undefined }[]) {
    return JSON.stringify([patientId, rows.map(row => [row.id, row.version]).sort()]);
}
