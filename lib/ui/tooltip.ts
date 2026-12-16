export type TooltipDataAttributes = {
  'data-tooltip'?: string;
  'data-tooltip-shortcut'?: string;
};

export function tooltipProps(text?: string | null, shortcut?: string): TooltipDataAttributes {
  const clean = text?.trim();
  if (!clean) return {};
  return shortcut ? { 'data-tooltip': clean, 'data-tooltip-shortcut': shortcut } : { 'data-tooltip': clean };
}
