'use client';

import { type CSSProperties, useEffect, useId, useRef, useState } from 'react';

type LumeFiloStyle = CSSProperties & {
    '--lume-filo-fill'?: number;
};

const CONNECTOR_DRAW_FALLBACK_MS = 300;

let activeFiloMotion: string | null = null;

function releaseFiloMotion(id: string) {
    if (activeFiloMotion === id) activeFiloMotion = null;
}

/* un solo primitivo SVG per la continuita temporale e la provenienza. */
export function LumeFilo({ className }: { className: string }) {
    const drawId = useId();
    const pathRef = useRef<SVGPathElement>(null);
    const [visibleFill, setVisibleFill] = useState(0);
    const [draws, setDraws] = useState(false);

    useEffect(() => {
        const pathElement = pathRef.current;
        if (!pathElement) return;

        if (activeFiloMotion) {
            setVisibleFill(100);
            return;
        }

        activeFiloMotion = drawId;
        setDraws(true);
        const frame = requestAnimationFrame(() => setVisibleFill(100));
        const release = () => releaseFiloMotion(drawId);
        const settle = () => { release(); setDraws(false); };
        const fallback = window.setTimeout(settle, CONNECTOR_DRAW_FALLBACK_MS);
        pathElement.addEventListener('transitionend', settle, { once: true });

        return () => {
            cancelAnimationFrame(frame);
            window.clearTimeout(fallback);
            pathElement.removeEventListener('transitionend', settle);
            release();
        };
    }, [drawId]);

    return (
        <svg
            aria-hidden="true"
            focusable="false"
            className={`pointer-events-none overflow-visible ${className}`}
            data-lume-filo="connettore"
            preserveAspectRatio="none"
            viewBox="0 0 20 14"
            style={{ color: 'var(--lume-accent)' }}
        >
            <path
                ref={pathRef}
                className="lume-filo-draw"
                data-lume-filo-static={draws ? undefined : 'true'}
                data-lume-filo-complete={!draws && visibleFill >= 100 ? 'true' : undefined}
                d="M 1 1 C 1 8 7 11 19 11"
                fill="none"
                pathLength="100"
                stroke="currentColor"
                strokeLinecap="round"
                strokeWidth="1"
                style={{
                    '--lume-filo-fill': visibleFill,
                } as LumeFiloStyle}
                vectorEffect="non-scaling-stroke"
            />
        </svg>
    );
}
