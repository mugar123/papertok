import type { Ref } from 'react';

import Petri from '../onboarding/petri.tsx';
import ScientificText from '../scientific-text.ts';

/**
 * `waits` holds Petri and the label back for a moment, for a load that usually ends first.
 * `leaving` is the sheet on its way out over what it was waiting for (use-reader-motion.ts).
 */
export default function ViewerLoading({ label, waits, leaving, ref, paperTitle }: {
  label: string; waits?: boolean; leaving?: boolean; ref?: Ref<HTMLDivElement>; paperTitle?: string;
}) {
  // The reader already knows the title. Keep it at the exact measure of the
  // first page while the text arrives, without a second heading or tab stop.
  if (paperTitle) return (
    <div className="pdf-loading reader-wait" role="status" ref={ref} data-leaving={leaving ? '' : undefined}>
      <div className="reader-wait-paper">
        <div className="reader-wait-title" aria-hidden="true"><ScientificText>{paperTitle}</ScientificText></div>
        <div className="reader-wait-lines" aria-hidden="true">
          <div className="reader-wait-byline"><span /><span /><span /></div>
          <span className="reader-wait-heading" />
          <span /><span /><span /><span />
        </div>
        <p className="visually-hidden">{label}</p>
      </div>
    </div>
  );
  return (
    <div className="pdf-loading" role="status" ref={ref} data-waits={waits ? '' : undefined} data-leaving={leaving ? '' : undefined}>
      <Petri pose="download" className="petri-loader" />
      <p>{label}</p>
    </div>
  );
}
