import type { Ref } from 'react';
import '../feed/skeleton-card.css';
import Petri from '../onboarding/petri.tsx';
import { EmptyState } from '../ui/empty-state.tsx';
import { Working } from '../ui/working.tsx';
import type { AgentToggle } from './agent-chat-button.tsx';
import { EditorBar } from './editor-bar.tsx';

/** The placeholder source's lines, as a share of the column; 0 is a blank line between blocks. */
const SOURCE_LINES = [46, 30, 0, 38, 54, 0, 22, 88, 97, 81, 92, 57, 0, 26, 94, 85, 100, 44];
const FILE_ROWS = [64, 46, 72, 38, 55];

/**
 * The source's numbered placeholder lines: under the bar while the project opens, and in the
 * source column while its first file is read.
 */
export function SourceLines() {
  return SOURCE_LINES.map((width, index) => (
    <span key={index} className="le-loading-line" style={{ '--line': index }}>
      <span className="le-loading-number">{index + 1}</span>
      <span className="le-loading-text">{width > 0 && <span className="sk-block" style={{ width: `${width}%` }} />}</span>
    </span>
  ));
}

/**
 * The columns the editor will have, drawn as placeholders: rows for the files, numbered lines
 * for the source and, where the PDF will be, the words for what is happening. With `onGone` they
 * are the opening's, left over the project that has just arrived: they say nothing, take no
 * pointer, dissolve (latex-editor.css) and report when they are gone.
 */
export function SourcePlaceholders({ arxivId, onGone }: { arxivId?: string; onGone?: () => void }) {
  return (
    <div
      className="le-loading"
      data-leaving={onGone ? '' : undefined}
      aria-hidden={onGone ? true : undefined}
      onAnimationEnd={onGone && ((event) => { if (event.target === event.currentTarget) onGone(); })}
    >
      <div className="le-loading-columns">
        <div className="le-loading-rail" aria-hidden="true">
          {FILE_ROWS.map((width, index) => <span key={index} className="sk-block" style={{ width: `${width}%` }} />)}
        </div>
        <div className="le-loading-source" aria-hidden="true">
          <SourceLines />
        </div>
        <EmptyState
          className="le-loading-words"
          role={onGone ? undefined : 'status'}
          as="p"
          art={<Petri pose="download" />}
          title={<Working>{arxivId ? 'Looking for the source on arXiv…' : 'Opening the source project…'}</Working>}
        >
          {arxivId ? 'The authors’ LaTeX opens here if arXiv has it.' : null}
        </EmptyState>
      </div>
    </div>
  );
}

/**
 * The editor while its source is on the way: the editor's own bar, its project controls disabled,
 * and under it the columns the editor will have, drawn as placeholders from the first frame, so
 * the source arrives into a frame that is already there.
 */
export function SourceLoading({ title, arxivId, agent, agentRef }: { title: string; arxivId?: string; agent: AgentToggle | null; agentRef?: Ref<HTMLButtonElement> }) {
  return (
    <>
      <EditorBar agent={agent} agentRef={agentRef} title={title} meta={arxivId && <span>arXiv:{arxivId}</span>} project={null} />
      <SourcePlaceholders arxivId={arxivId} />
      {/* The open editor's status line, empty: the columns end where the editor's will. */}
      <div className="le-foot" aria-hidden="true" />
    </>
  );
}
