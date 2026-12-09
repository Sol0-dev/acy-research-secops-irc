import type { GraphNode } from './types';

export interface NodeRelation {
  direction: 'in' | 'out';
  label?: string;
  node: GraphNode;
}

interface NodeInspectorProps {
  node: GraphNode | null;
  channelId?: string;
  relations?: NodeRelation[];
  onSelectRelation?: (nodeId: string) => void;
  emptyHint?: string;
}

function formatTime(value?: string) {
  return value ? String(value) : '-';
}

function Evidence({
  label,
  value,
}: {
  label: string;
  value?: string;
}) {
  if (!value) return null;
  return (
    <details className="border border-[#2a2a30] bg-[#050506]">
      <summary className="cursor-pointer px-2.5 py-1.5 text-[13px] uppercase tracking-wider text-[#71717a]">
        {label}
      </summary>
      <pre className="max-h-64 overflow-auto whitespace-pre-wrap break-words border-t border-[#2a2a30] px-2.5 py-2 text-[13px] text-[#a1a1aa]">
        {value}
      </pre>
    </details>
  );
}

export default function NodeInspector({
  node,
  channelId,
  relations = [],
  onSelectRelation,
  emptyHint = 'click a node to inspect who created it and read its full intel.',
}: NodeInspectorProps) {
  if (!node) {
    return (
      <div className="text-[14px] leading-relaxed text-[#71717a]">{emptyHint}</div>
    );
  }

  return (
    <div className="space-y-3 text-[14px] leading-relaxed">
      <div className="space-y-1.5 border-b border-[#2a2a30] pb-2.5">
        <div className="flex flex-wrap items-center gap-2">
          <span className="border border-[#2a2a30] px-1.5 py-0.5 text-[12px] uppercase tracking-wider text-[#a1a1aa]">
            {node.kind}
          </span>
          <span className="min-w-0 break-words text-[17px] text-[#f4f4f5]">
            {node.label}
          </span>
        </div>
        <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-2 gap-y-1 text-[13px]">
          <dt className="text-[#71717a]">created by</dt>
          <dd className="min-w-0 break-words text-[#f4f4f5]">
            @{node.createdBy}
            <span className="text-[#71717a]"> · {formatTime(node.time)}</span>
          </dd>
          {channelId && (
            <>
              <dt className="text-[#71717a]">channel</dt>
              <dd className="min-w-0 break-words text-[#a1a1aa]">{channelId}</dd>
            </>
          )}
          {node.updatedBy && (
            <>
              <dt className="text-[#71717a]">refined by</dt>
              <dd className="min-w-0 break-words text-[#a1a1aa]">
                @{node.updatedBy}
                <span className="text-[#71717a]"> · {formatTime(node.updatedTime)}</span>
              </dd>
            </>
          )}
          {node.state && (
            <>
              <dt className="text-[#71717a]">state</dt>
              <dd className="text-[#60a5fa]">{node.state}</dd>
            </>
          )}
          {node.assignee && (
            <>
              <dt className="text-[#71717a]">assignee</dt>
              <dd className="text-[#fbbf24]">@{node.assignee}</dd>
            </>
          )}
          {node.priority !== undefined && (
            <>
              <dt className="text-[#71717a]">priority</dt>
              <dd className="text-[#a1a1aa]">{node.priority}</dd>
            </>
          )}
        </dl>
      </div>

      {node.intel?.phase && (
        <div className="text-[#4ade80]">phase: {node.intel.phase}</div>
      )}
      {node.intel?.technique && (
        <div className="whitespace-pre-wrap text-[#d4d4d8]">
          {node.intel.technique}
        </div>
      )}
      {node.notes && (
        <div className="whitespace-pre-wrap text-[#a1a1aa]">{node.notes}</div>
      )}

      <div className="space-y-1.5">
        <Evidence label="commands" value={node.intel?.commands} />
        <Evidence label="scripts" value={node.intel?.scripts} />
        <Evidence label="request" value={node.intel?.request} />
        <Evidence label="response" value={node.intel?.response} />
      </div>

      {(node.intel?.chain || node.intel?.lessons || node.intel?.references) && (
        <div className="space-y-1 text-[#a1a1aa]">
          {node.intel?.chain && (
            <div className="whitespace-pre-wrap">chain: {node.intel.chain}</div>
          )}
          {node.intel?.lessons && (
            <div className="whitespace-pre-wrap">lessons: {node.intel.lessons}</div>
          )}
          {node.intel?.references && (
            <div className="whitespace-pre-wrap">
              references: {node.intel.references}
            </div>
          )}
        </div>
      )}

      <Evidence label="template" value={node.intel?.template} />

      {node.intel?.tags && node.intel.tags.length > 0 && (
        <div className="flex flex-wrap gap-1">
          {node.intel.tags.map((tag) => (
            <span
              key={tag}
              className="border border-[#2a2a30] px-1.5 py-0.5 text-[12px] text-[#71717a]"
            >
              {tag}
            </span>
          ))}
        </div>
      )}

      <div className="space-y-1.5 border-t border-[#2a2a30] pt-2">
        <div className="text-[13px] uppercase tracking-wider text-[#71717a]">
          relations · {relations.length}
        </div>
        {relations.length === 0 && (
          <div className="text-[13px] text-[#71717a]">no relations yet</div>
        )}
        {relations.map((relation) => (
          <div key={`${relation.direction}-${relation.node.id}-${relation.label ?? ''}`}>
            {onSelectRelation ? (
              <button
                type="button"
                onClick={() => onSelectRelation(relation.node.id)}
                className="w-full text-left text-[13px] text-[#a1a1aa] hover:text-[#4ade80]"
              >
                {relation.direction === 'out' ? '->' : '<-'}
                {relation.label ? ` [${relation.label}]` : ''} {relation.node.label}
                <span className="text-[#71717a]"> · @{relation.node.createdBy}</span>
              </button>
            ) : (
              <div className="text-[13px] text-[#a1a1aa]">
                {relation.direction === 'out' ? '->' : '<-'}
                {relation.label ? ` [${relation.label}]` : ''} {relation.node.label}
                <span className="text-[#71717a]"> · @{relation.node.createdBy}</span>
              </div>
            )}
          </div>
        ))}
      </div>
    </div>
  );
}
