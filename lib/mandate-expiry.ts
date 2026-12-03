export function formatMandateExpiry(expiresAt: number, now: number): string {
    const target = new Date(expiresAt);
    const reference = new Date(now || Date.now());
    const time = target.toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' });
    const sameDay = target.getFullYear() === reference.getFullYear()
        && target.getMonth() === reference.getMonth()
        && target.getDate() === reference.getDate();
    if (sameDay) return `fino alle ${time}`;
    const tomorrow = new Date(reference.getFullYear(), reference.getMonth(), reference.getDate() + 1);
    const isTomorrow = target.getFullYear() === tomorrow.getFullYear()
        && target.getMonth() === tomorrow.getMonth()
        && target.getDate() === tomorrow.getDate();
    if (isTomorrow) return `fino a domani alle ${time}`;
    const day = target.toLocaleDateString('it-IT', { day: '2-digit', month: '2-digit' });
    return `fino al ${day} alle ${time}`;
}
