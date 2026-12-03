import { useMemo, useRef, useState } from 'react';
import type { NewsPage } from './types';

interface ResearchPanelProps {
  pages?: NewsPage[];
  brief?: string;
  briefHidden?: boolean;
  onClose: () => void;
}

export default function ResearchPanel({
  pages = [],
  brief = '',
  briefHidden = false,
  onClose,
}: ResearchPanelProps) {
  const contentRef = useRef<HTMLDivElement | null>(null);
  const [copied, setCopied] = useState(false);

  const copyBrief = async () => {
    try {
      await navigator.clipboard.writeText(contentRef.current?.innerText ?? '');
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1500);
    } catch {
      setCopied(false);
    }
  };

  const orderedPages = useMemo(() => {
    const items = [...pages];
    if (!briefHidden && brief.trim()) {
      items.unshift({
        id: 'research-brief',
        title: 'Research brief',
        slug: 'research-brief',
        body: brief,
        published: true,
        createdBy: 'admin',
        createdAt: '',
        updatedAt: '',
      });
    }
    return items.sort((a, b) => {
      if (a.id === 'research-brief') return -1;
      if (b.id === 'research-brief') return 1;
      return new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime();
    });
  }, [pages, brief, briefHidden]);

  return (
    <div className="flex-1 flex flex-col min-w-0 bg-[#fafafa] dark:bg-[#0c0c0e] overflow-hidden">
      <div className="px-4 sm:px-5 py-3 border-b border-[#e5e5e5] dark:border-[#1a1a1e] flex flex-wrap items-center gap-2 shrink-0">
        <button
          type="button"
          onClick={onClose}
          className="font-mono text-[15px] text-[#71717a] hover:text-[#18181b] dark:hover:text-[#f4f4f5]"
        >
          &larr; chat
        </button>
        <span className="w-1.5 h-1.5 rounded-full bg-[#16a34a] dark:bg-[#4ade80]" />
        <span className="font-mono text-base font-medium truncate">
          research // admin-managed
        </span>
        <span className="font-mono text-[14px] text-[#71717a]">
          {orderedPages.length} page{orderedPages.length === 1 ? '' : 's'}
        </span>
        <button
          type="button"
          onClick={() => void copyBrief()}
          className="ml-auto font-mono text-[14px] text-[#71717a] hover:text-[#16a34a] dark:hover:text-[#4ade80] border border-[#e5e5e5] dark:border-[#1a1a1e] px-1.5 py-0.5"
        >
          {copied ? 'copied' : 'copy research'}
        </button>
      </div>

      <div
        ref={contentRef}
        className="flex-1 overflow-y-auto px-4 sm:px-6 py-4 space-y-4 font-mono text-[15px] leading-relaxed text-[#18181b] dark:text-[#f4f4f5]"
      >
        <section className="space-y-3">
          <h2 className="text-[15px] uppercase tracking-wider text-[#16a34a] dark:text-[#4ade80]">
            research
          </h2>
          {orderedPages.length === 0 ? (
            <div className="border border-[#e5e5e5] dark:border-[#1a1a1e] p-3 text-[#71717a]">
              no research content published yet.
            </div>
          ) : (
            orderedPages.map((page) => (
              <article
                key={page.id}
                className="border border-[#e5e5e5] dark:border-[#1a1a1e] bg-white/40 dark:bg-[#09090b] p-3 space-y-2"
              >
                <h3 className="text-[18px] text-[#18181b] dark:text-[#f4f4f5]">{page.title}</h3>
                <div className="text-[14px] text-[#71717a]">
                  /{page.slug}
                  {page.updatedAt
                    ? ` · updated ${new Date(page.updatedAt).toLocaleString()}`
                    : ''}
                </div>
                <div className="whitespace-pre-wrap text-[#52525b] dark:text-[#a1a1aa]">
                  {page.body}
                </div>
              </article>
            ))
          )}
        </section>
      </div>
    </div>
  );
}
