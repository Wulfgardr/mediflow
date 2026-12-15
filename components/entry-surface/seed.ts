function escapeClinicalDraftText(value: string): string {
    return value
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

export function formatVisitDraftAsClinicalHtml(value: string): string {
    return value
        .trim()
        .split(/\n{2,}/)
        .map((block) => `<p>${escapeClinicalDraftText(block.trim()).replace(/\n/g, '<br>')}</p>`)
        .join('');
}

export function seedDraft(seed: string) {
    return seed.trim() ? { content: formatVisitDraftAsClinicalHtml(seed), editState: 'dirty' as const } : { content: '', editState: 'pristine' as const };
}
