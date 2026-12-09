export function formatCountLabel(
  count: number,
  singular: string,
  plural: string,
  options?: { template: boolean },
): string {
  const text = count === 1 ? singular : plural;
  const formattedCount = count.toLocaleString('it-IT');
  return options?.template ? text.replaceAll('{count}', formattedCount) : `${formattedCount} ${text}`;
}

export function formatBytes(value: number): string {
  const [amount, unit] = value < 1024 ? [value, 'B'] : value < 1024 * 1024 ? [value / 1024, 'KB'] : [value / (1024 * 1024), 'MB'];
  return `${amount.toLocaleString('it-IT', { maximumFractionDigits: 1 })} ${unit}`;
}
