'use client';

import { useEffect, useRef, useState, type RefObject } from 'react';

export const GLOBAL_TOOLTIP_ID = 'mf-global-tooltip';

export type ActiveTooltip = {
  text: string;
  shortcut: string | undefined;
  left: number;
  top: number;
  arrow: number;
  placement: 'top' | 'bottom';
};

function accessibleName(element: HTMLElement): string {
  return (element.getAttribute('aria-label') || element.textContent || '').replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT');
}

function attachDescribedBy(trigger: HTMLElement, text: string, shortcut?: string): (() => void) | null {
  if (!shortcut && accessibleName(trigger) === text.replace(/\s+/gu, ' ').trim().toLocaleLowerCase('it-IT')) return null;
  const previous = trigger.getAttribute('aria-describedby');
  const tokens = previous ? previous.split(/\s+/u).filter(Boolean) : [];
  if (!tokens.includes(GLOBAL_TOOLTIP_ID)) {
    trigger.setAttribute('aria-describedby', [...tokens, GLOBAL_TOOLTIP_ID].join(' '));
  }
  return () => {
    if (previous === null) trigger.removeAttribute('aria-describedby');
    else trigger.setAttribute('aria-describedby', previous);
  };
}

function computePosition(trigger: HTMLElement, tip: HTMLElement | null): Pick<ActiveTooltip, 'left' | 'top' | 'arrow' | 'placement'> {
  const rect = trigger.getBoundingClientRect();
  const boundary = trigger.closest('[data-tooltip-boundary]')?.getBoundingClientRect() ?? rect;
  const vw = window.visualViewport?.width ?? window.innerWidth;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  const width = tip?.offsetWidth || Math.min(260, vw - 16);
  const height = tip?.offsetHeight || 34;
  const gap = 8;
  const fitsTop = boundary.top - height - gap >= gap;
  const fitsBottom = boundary.bottom + height + gap <= vh - gap;
  const onLowerRow = rect.top - boundary.top > rect.height / 2;
  const placement = fitsTop && !(onLowerRow && fitsBottom) ? 'top' : 'bottom';
  const rawTop = placement === 'top' ? boundary.top - height - gap : boundary.bottom + gap;
  const top = Math.max(gap, Math.min(rawTop, vh - height - gap));
  const rawLeft = rect.left + rect.width / 2 - width / 2;
  const left = Math.max(gap, Math.min(rawLeft, vw - width - gap));
  const arrow = Math.max(12, Math.min(rect.left + rect.width / 2 - left, width - 12));
  return { left: Math.round(left), top: Math.round(top), arrow: Math.round(arrow), placement };
}

export function useTooltipLayer(tipRef: RefObject<HTMLDivElement | null>): ActiveTooltip | null {
  const [active, setActive] = useState<ActiveTooltip | null>(null);
  const anchorRef = useRef<HTMLElement | null>(null);
  const openTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const closeTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const lastClosedAtRef = useRef(0);
  const restoreAriaRef = useRef<(() => void) | null>(null);
  const observerRef = useRef<MutationObserver | null>(null);

  useEffect(() => {
    const clearTimers = () => {
      clearTimeout(openTimerRef.current);
      clearTimeout(closeTimerRef.current);
    };

    const hideVisible = () => {
      observerRef.current?.disconnect();
      observerRef.current = null;
      restoreAriaRef.current?.();
      restoreAriaRef.current = null;
      if (anchorRef.current) lastClosedAtRef.current = Date.now();
      anchorRef.current = null;
      setActive(null);
    };

    const hideNow = () => {
      clearTimers();
      hideVisible();
    };

    const showFor = (trigger: HTMLElement) => {
      const text = trigger.dataset.tooltip?.trim();
      if (!text || !trigger.isConnected || trigger.matches('[aria-haspopup][aria-expanded="true"]')) return;
      const shortcut = trigger.dataset.tooltipShortcut?.trim() || undefined;
      observerRef.current?.disconnect();
      restoreAriaRef.current?.();
      restoreAriaRef.current = attachDescribedBy(trigger, text, shortcut);
      anchorRef.current = trigger;
      const observer = new MutationObserver(hideNow);
      observer.observe(trigger, { attributeFilter: ['data-tooltip', 'data-tooltip-shortcut', 'aria-expanded'] });
      observerRef.current = observer;
      const pos = computePosition(trigger, tipRef.current);
      setActive({ text, shortcut, ...pos });
      requestAnimationFrame(() => {
        if (anchorRef.current !== trigger || !trigger.isConnected) return;
        setActive({ text, shortcut, ...computePosition(trigger, tipRef.current) });
      });
    };

    const scheduleShow = (trigger: HTMLElement, immediate: boolean) => {
      clearTimers();
      if (anchorRef.current === trigger) return;
      if (immediate) return showFor(trigger);
      const warm = Date.now() - lastClosedAtRef.current < 400 || anchorRef.current !== null;
      openTimerRef.current = setTimeout(() => trigger.matches(':hover') && showFor(trigger), warm ? 60 : 220);
    };

    const scheduleHide = () => {
      clearTimers();
      closeTimerRef.current = setTimeout(hideNow, 120);
    };

    const closest = (target: EventTarget | null, selector = '[data-tooltip]') =>
      target instanceof Element ? target.closest<HTMLElement>(selector) : null;
    const tipSelector = '#' + GLOBAL_TOOLTIP_ID;

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      if (closest(event.target, tipSelector)) {
        clearTimeout(closeTimerRef.current);
        return;
      }
      const trigger = closest(event.target);
      if (trigger) scheduleShow(trigger, false);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const trigger = closest(event.target);
      if (!trigger && !closest(event.target, tipSelector)) return;
      const next = event.relatedTarget;
      if (closest(next, tipSelector) || (next instanceof Node && trigger?.contains(next))) return;
      scheduleHide();
    };

    const onFocusIn = (event: FocusEvent) => {
      const trigger = closest(event.target);
      if (trigger && trigger.matches(':focus-visible')) scheduleShow(trigger, true);
    };

    const onFocusOut = (event: FocusEvent) => {
      if (anchorRef.current && anchorRef.current === closest(event.target)) hideNow();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape') hideNow();
    };

    document.addEventListener('pointerover', onPointerOver);
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', hideNow, true);
    window.addEventListener('scroll', hideVisible, true);
    window.addEventListener('resize', hideNow);
    return () => {
      hideNow();
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', hideNow, true);
      window.removeEventListener('scroll', hideVisible, true);
      window.removeEventListener('resize', hideNow);
    };
  }, [tipRef]);

  return active;
}
