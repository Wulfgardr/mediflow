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

type TooltipAnchor = {
  trigger: HTMLElement;
  text: string;
  shortcut: string | undefined;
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
  const vw = window.visualViewport?.width ?? window.innerWidth;
  const vh = window.visualViewport?.height ?? window.innerHeight;
  const width = tip?.offsetWidth || Math.min(260, vw - 16);
  const height = tip?.offsetHeight || 34;
  const gap = 8;
  const fitsTop = rect.top - height - gap >= gap;
  const placement = fitsTop ? 'top' : 'bottom';
  const rawTop = fitsTop ? rect.top - height - gap : rect.bottom + gap;
  const top = Math.max(gap, Math.min(rawTop, vh - height - gap));
  const rawLeft = rect.left + rect.width / 2 - width / 2;
  const left = Math.max(gap, Math.min(rawLeft, vw - width - gap));
  const arrow = Math.max(12, Math.min(rect.left + rect.width / 2 - left, width - 12));
  return { left: Math.round(left), top: Math.round(top), arrow: Math.round(arrow), placement };
}

export function useTooltipLayer(tipRef: RefObject<HTMLDivElement | null>): ActiveTooltip | null {
  const [active, setActive] = useState<ActiveTooltip | null>(null);
  const anchorRef = useRef<TooltipAnchor | null>(null);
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

    const hideNow = () => {
      clearTimers();
      observerRef.current?.disconnect();
      observerRef.current = null;
      restoreAriaRef.current?.();
      restoreAriaRef.current = null;
      if (anchorRef.current) lastClosedAtRef.current = Date.now();
      anchorRef.current = null;
      setActive(null);
    };

    const showFor = (trigger: HTMLElement) => {
      const text = trigger.dataset.tooltip?.trim();
      if (!text || !trigger.isConnected) return;
      const shortcut = trigger.dataset.tooltipShortcut?.trim() || undefined;
      observerRef.current?.disconnect();
      restoreAriaRef.current?.();
      restoreAriaRef.current = attachDescribedBy(trigger, text, shortcut);
      anchorRef.current = { trigger, text, shortcut };
      const observer = new MutationObserver(() => {
        if (!trigger.isConnected || !trigger.dataset.tooltip?.trim()) hideNow();
      });
      observer.observe(trigger, { attributes: true, attributeFilter: ['data-tooltip'] });
      observerRef.current = observer;
      const pos = computePosition(trigger, tipRef.current);
      setActive({ text, shortcut, ...pos });
      requestAnimationFrame(() => {
        if (anchorRef.current?.trigger !== trigger || !trigger.isConnected) return;
        setActive({ text, shortcut, ...computePosition(trigger, tipRef.current) });
      });
    };

    const scheduleShow = (trigger: HTMLElement, immediate: boolean) => {
      clearTimers();
      if (anchorRef.current?.trigger === trigger) return;
      if (immediate) {
        showFor(trigger);
        return;
      }
      const warm = Date.now() - lastClosedAtRef.current < 400 || anchorRef.current !== null;
      openTimerRef.current = setTimeout(() => showFor(trigger), warm ? 60 : 220);
    };

    const scheduleHide = () => {
      clearTimeout(openTimerRef.current);
      clearTimeout(closeTimerRef.current);
      closeTimerRef.current = setTimeout(hideNow, 120);
    };

    const findTrigger = (target: EventTarget | null) =>
      target instanceof Element ? target.closest<HTMLElement>('[data-tooltip]') : null;

    const onPointerOver = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      if (event.target instanceof Element && event.target.closest(`#${GLOBAL_TOOLTIP_ID}`)) {
        clearTimeout(closeTimerRef.current);
        return;
      }
      const trigger = findTrigger(event.target);
      if (trigger) scheduleShow(trigger, false);
    };

    const onPointerOut = (event: PointerEvent) => {
      if (event.pointerType === 'touch') return;
      const leavingTip = event.target instanceof Element && Boolean(event.target.closest(`#${GLOBAL_TOOLTIP_ID}`));
      const trigger = findTrigger(event.target);
      if (!trigger && !leavingTip) return;
      const next = event.relatedTarget instanceof Element ? event.relatedTarget : null;
      if (next && (next.closest(`#${GLOBAL_TOOLTIP_ID}`) || (trigger && trigger.contains(next)))) return;
      scheduleHide();
    };

    const onFocusIn = (event: FocusEvent) => {
      const trigger = findTrigger(event.target);
      if (trigger && trigger.matches(':focus-visible')) scheduleShow(trigger, true);
    };

    const onFocusOut = (event: FocusEvent) => {
      if (anchorRef.current?.trigger === findTrigger(event.target)) hideNow();
    };

    const onKeyDown = (event: KeyboardEvent) => {
      if (event.key === 'Escape' && anchorRef.current) hideNow();
    };

    document.addEventListener('pointerover', onPointerOver);
    document.addEventListener('pointerout', onPointerOut);
    document.addEventListener('focusin', onFocusIn);
    document.addEventListener('focusout', onFocusOut);
    document.addEventListener('keydown', onKeyDown, true);
    document.addEventListener('pointerdown', hideNow, true);
    window.addEventListener('scroll', hideNow, true);
    window.addEventListener('resize', hideNow);
    return () => {
      hideNow();
      document.removeEventListener('pointerover', onPointerOver);
      document.removeEventListener('pointerout', onPointerOut);
      document.removeEventListener('focusin', onFocusIn);
      document.removeEventListener('focusout', onFocusOut);
      document.removeEventListener('keydown', onKeyDown, true);
      document.removeEventListener('pointerdown', hideNow, true);
      window.removeEventListener('scroll', hideNow, true);
      window.removeEventListener('resize', hideNow);
    };
  }, [tipRef]);

  return active;
}
