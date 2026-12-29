import { Check } from '@phosphor-icons/react/dist/csr/Check';
import type { ReactNode } from 'react';

export function ActivityIcon({ busy, done, children }: { busy: boolean; done?: boolean; children?: ReactNode }) {
  return (
    <span className="orb-square" data-busy={busy || undefined} data-done={done || undefined} aria-hidden="true">
      <span className="orb-ring" />
      <span>{done ? <Check weight="bold" size={14} /> : children}</span>
    </span>
  );
}
