'use client';

import { useRef } from 'react';
import { GLOBAL_TOOLTIP_ID, useTooltipLayer } from '@/lib/hooks/effects/use-tooltip-layer';

export function TooltipLayer() {
  const tipRef = useRef<HTMLDivElement>(null);
  const tooltip = useTooltipLayer(tipRef);

  if (!tooltip) return null;

  return (
    <div
      ref={tipRef}
      id={GLOBAL_TOOLTIP_ID}
      role="tooltip"
      className="mf-tooltip"
      data-placement={tooltip.placement}
      style={{ left: tooltip.left, top: tooltip.top }}
    >
      <span>{tooltip.text}</span>
      {tooltip.shortcut ? <kbd className="mf-tooltip-kbd">{tooltip.shortcut}</kbd> : null}
    </div>
  );
}
