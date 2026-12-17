'use client';

import { useRef, type CSSProperties } from 'react';
import { GLOBAL_TOOLTIP_ID, useTooltipLayer } from '@/lib/hooks/effects/use-tooltip-layer';

type TooltipStyle = CSSProperties & { '--mf-tooltip-arrow': string };

export function TooltipLayer() {
  const tipRef = useRef<HTMLDivElement>(null);
  const tooltip = useTooltipLayer(tipRef);

  if (!tooltip) return null;

  const style: TooltipStyle = { left: tooltip.left, top: tooltip.top, '--mf-tooltip-arrow': `${tooltip.arrow}px` };

  return (
    <div
      ref={tipRef}
      id={GLOBAL_TOOLTIP_ID}
      role="tooltip"
      className="mf-tooltip"
      data-placement={tooltip.placement}
      style={style}
    >
      <span>{tooltip.text}</span>
      {tooltip.shortcut ? <kbd className="mf-tooltip-kbd">{tooltip.shortcut}</kbd> : null}
    </div>
  );
}
