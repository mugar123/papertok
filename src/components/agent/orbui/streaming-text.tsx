import type { ReactNode } from 'react';

// The live caret is painted alongside the last paragraph. Retain the rich
// document as one selectable run, even across a Markdown or KaTeX reparse.
export function StreamingText({ streaming, children }: { streaming: boolean; children: ReactNode }) {
  return <div className="orb-stream" data-streaming={streaming || undefined}>{children}</div>;
}
