'use client';

import dynamic from 'next/dynamic';
import { isPlainMarkdownParagraph } from '@/lib/clinical-rich-text';

const ReactMarkdown = dynamic(() => import('react-markdown'), { loading: () => null });

export function ClinicalMarkdown({ children }: { children: string }) {
    return isPlainMarkdownParagraph(children) ? <p>{children}</p> : <ReactMarkdown>{children}</ReactMarkdown>;
}
