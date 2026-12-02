'use client';

import { isClinicalRichTextHtml, sanitizeClinicalRichTextHtml } from '@/lib/clinical-rich-text';
import { cn } from '@/lib/utils';
import { ClinicalMarkdown } from '@/components/clinical-markdown';

interface ClinicalRichTextContentProps {
    className?: string;
    content: string;
}

export function ClinicalRichTextContent({ className, content }: ClinicalRichTextContentProps) {
    if (isClinicalRichTextHtml(content)) {
        return (
            <div
                className={cn('clinical-rich-text', className)}
                dangerouslySetInnerHTML={{ __html: sanitizeClinicalRichTextHtml(content) }}
            />
        );
    }

    return (
        <div className={cn('clinical-rich-text', className)}>
            <ClinicalMarkdown>{content}</ClinicalMarkdown>
        </div>
    );
}
