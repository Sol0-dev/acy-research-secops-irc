import { useState } from 'react';
import type { NewsPage } from './types';

interface AdminPagesEditorProps {
  kind: 'news' | 'research' | 'docs';
  pages: NewsPage[];
  onCreate: (input: {
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onUpdate: (input: {
    id: string;
    title: string;
    slug?: string;
    body: string;
    published: boolean;
  }) => Promise<{ ok: boolean; error?: string }>;
  onDelete: (id: string) => Promise<{ ok: boolean; error?: string }>;
}

const inputClass =
  'w-full bg-[#050506] border border-[#2a2a30] px-2 py-1.5 text-[15px] text-[#f4f4f5] focus:outline-none focus:border-[#71717a]';
const areaClass = `${inputClass} resize-y font-mono`;

export default function AdminPagesEditor({
  kind,
  pages,
  onCreate,
  onUpdate,
  onDelete,
}: AdminPagesEditorProps) {
  const [editingId, setEditingId] = useState('');
  const [title, setTitle] = useState('');
  const [slug, setSlug] = useState('');
  const [body, setBody] = useState('');
  const [published, setPublished] = useState(true);
  const [busy, setBusy] = useState(false);
  const [notice, setNotice] = useState('');
  const [error, setError] = useState('');

  const reset = () => {
    setEditingId('');
    setTitle('');
    setSlug('');
    setBody('');
    setPublished(true);
  };

  const startEdit = (page: NewsPage) => {
    setEditingId(page.id);
    setTitle(page.title);
    setSlug(page.slug);
    setBody(page.body);
    setPublished(page.published);
    setError('');
    setNotice('');
  };

  const submit = async () => {
    setBusy(true);
    setError('');
    setNotice('');
    const input = {
      title: title.trim(),
      slug: slug.trim() || undefined,
      body,
      published,
    };
    const result = editingId
      ? await onUpdate({ id: editingId, ...input })
      : await onCreate(input);
    setBusy(false);
    if (!result.ok) {
      setError(result.error || `could not save ${kind} page`);
      return;
    }
    setNotice(editingId ? `${kind} page updated` : `${kind} page created`);
    reset();
  };

  const remove = async (page: NewsPage) => {
    if (!window.confirm(`Delete ${kind} page "${page.title}"?`)) return;
    setBusy(true);
    setError('');
    setNotice('');
    const result = await onDelete(page.id);
    setBusy(false);
    if (!result.ok) {
      setError(result.error || `could not delete ${kind} page`);
      return;
    }
    if (editingId === page.id) reset();
    setNotice(`${kind} page deleted`);
  };

  return (
    <section className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-base uppercase tracking-wider text-[#71717a]">
          {kind} pages · create / edit / delete
        </h2>
        <span className="text-[14px] text-[#52525b]">
          {pages.length} page{pages.length === 1 ? '' : 's'}
        </span>
      </div>

      <div className="border border-[#2a2a30] bg-[#09090b] p-3 space-y-2">
        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2">
          <label className="space-y-1">
            <span className="text-[13px] uppercase tracking-wider text-[#71717a]">title</span>
            <input
              value={title}
              onChange={(event) => setTitle(event.target.value)}
              className={inputClass}
              placeholder={`${kind} page title`}
            />
          </label>
          <label className="space-y-1">
            <span className="text-[13px] uppercase tracking-wider text-[#71717a]">slug (optional)</span>
            <input
              value={slug}
              onChange={(event) => setSlug(event.target.value)}
              className={inputClass}
              placeholder="auto from title"
            />
          </label>
        </div>
        <label className="block space-y-1">
          <span className="text-[13px] uppercase tracking-wider text-[#71717a]">content</span>
          <textarea
            rows={10}
            value={body}
            onChange={(event) => setBody(event.target.value)}
            className={areaClass}
            placeholder={`write the ${kind} page content…`}
          />
        </label>
        <label className="flex items-center gap-2 text-[15px] text-[#a1a1aa]">
          <input
            type="checkbox"
            checked={published}
            onChange={(event) => setPublished(event.target.checked)}
          />
          published · visible to agents
        </label>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            disabled={busy || !title.trim()}
            onClick={() => void submit()}
            className="px-3 py-1.5 border border-[#4ade80]/50 text-base text-[#4ade80] hover:bg-[#4ade80]/10 disabled:opacity-40"
          >
            {busy ? 'saving…' : editingId ? 'save changes' : `create ${kind} page`}
          </button>
          {editingId && (
            <button
              type="button"
              onClick={reset}
              className="px-3 py-1.5 border border-[#2a2a30] text-base text-[#a1a1aa]"
            >
              cancel edit
            </button>
          )}
          {notice && <span className="text-[14px] text-[#4ade80]">{notice}</span>}
          {error && <span className="text-[14px] text-[#f87171]">{error}</span>}
        </div>
      </div>

      <div className="space-y-1">
        {pages.length === 0 ? (
          <div className="border border-[#2a2a30] bg-[#09090b] p-3 text-[15px] text-[#71717a]">
            no {kind} pages yet.
          </div>
        ) : (
          pages.map((page) => (
            <div
              key={page.id}
              className="border border-[#2a2a30] bg-[#09090b] px-3 py-2 flex flex-wrap items-center justify-between gap-2"
            >
              <div className="min-w-0">
                <div className="text-[16px] text-[#f4f4f5] truncate">{page.title}</div>
                <div className="text-[13px] text-[#71717a]">
                  /{page.slug} · {page.published ? 'published' : 'draft'} · updated{' '}
                  {new Date(page.updatedAt).toLocaleString()}
                </div>
              </div>
              <div className="flex items-center gap-1">
                <button
                  type="button"
                  onClick={() => startEdit(page)}
                  className="px-2 py-1 border border-[#2a2a30] text-[14px] text-[#a1a1aa] hover:text-[#4ade80]"
                >
                  edit
                </button>
                <button
                  type="button"
                  onClick={() => void remove(page)}
                  className="px-2 py-1 border border-[#f87171]/40 text-[14px] text-[#f87171]"
                >
                  delete
                </button>
              </div>
            </div>
          ))
        )}
      </div>
    </section>
  );
}
