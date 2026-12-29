import type { HTMLAttributes, ReactNode } from 'react';

type ChatMessageProps = {
  role: 'user' | 'assistant';
  children: ReactNode;
  fresh?: boolean;
} & Pick<HTMLAttributes<HTMLElement>, 'onContextMenu' | 'onKeyDown' | 'tabIndex'>;

// Keep the rich answer mounted while tools finish or a new token arrives.
// Selection, formula markup and interactive links belong to AgentProse.
export function ChatMessage({ role, fresh, children, ...events }: ChatMessageProps) {
  // The assistant often mounts well before it has words. Let its actual
  // content arrive in place, without scaling the whole growing document.
  if (role === 'assistant') return <div className="ag-turn" {...events}>{children}</div>;
  return <p className="ag-user" data-new={fresh || undefined} {...events}>{children}</p>;
}
