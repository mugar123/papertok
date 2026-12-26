import { useId } from 'react';
import { ArrowUpRight } from '@phosphor-icons/react/dist/csr/ArrowUpRight';
import { ChatCircle } from '@phosphor-icons/react/dist/csr/ChatCircle';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { Quotes } from '@phosphor-icons/react/dist/csr/Quotes';
import { Translate } from '@phosphor-icons/react/dist/csr/Translate';
import { X } from '@phosphor-icons/react/dist/csr/X';
import { Button } from '../ui/button.tsx';
import { SuggestionChips } from './orbui/suggestion-chips.tsx';

export type PassageDraft = {
  scope: string;
  paused: boolean;
  quote: string;
  section: string;
  /** Already highlighted: no Highlight is offered. */
  highlighted?: boolean;
  locate: (withPointer: boolean) => void;
  ask: (prompt: string, keepDraft?: boolean) => boolean;
  highlight: (keepDraft?: boolean) => void;
  dismiss: () => void;
};

const ACTIONS = [
  { label: 'Explain', icon: <ChatCircle size={17} aria-hidden="true" /> },
  { label: 'Highlight', icon: <Highlighter size={17} aria-hidden="true" /> },
  { label: 'Translate to Spanish', hint: 'Translate the whole paper into Spanish', icon: <Translate size={17} aria-hidden="true" /> },
];

export function PassageQuote({ quote, section, locate }: Pick<PassageDraft, 'quote' | 'section' | 'locate'>) {
  const quoteId = useId();
  return (
    <button className="ag-source-quote" aria-describedby={quoteId} type="button" onClick={event => locate(event.detail > 0)}
      aria-label={`Go to passage in ${section}`}>
      <span><Quotes aria-hidden="true" size={14} /><span>{section}</span><ArrowUpRight aria-hidden="true" size={14} /></span>
      <q id={quoteId} dir="auto">{quote}</q>
    </button>
  );
}

export function PassagePrompt({ draft, disabled, translate, focusInput }: {
  draft: PassageDraft;
  disabled: boolean;
  translate: () => void;
  focusInput: () => void;
}) {
  const select = (label: string) => {
    focusInput();
    if (label === 'Explain') draft.ask('');
    else if (label === 'Highlight') draft.highlight();
    else if (label === 'Translate to Spanish') translate();
  };
  return (
    <div className="ag-passage-prompt">
      <div>
        <PassageQuote {...draft} />
        <Button size="icon-sm" variant="ghost" aria-label="Remove passage" title="Remove passage"
          onClick={() => { focusInput(); draft.dismiss(); }}>
          <X size={14} aria-hidden="true" />
        </Button>
      </div>
      {draft.paused
        ? <p className="ag-notice" role="status">Open the passage above to continue this question.</p>
        : <SuggestionChips suggestions={draft.highlighted ? ACTIONS.filter(action => action.label !== 'Highlight') : ACTIONS} onSelect={select} disabled={disabled} arrive />}
    </div>
  );
}
