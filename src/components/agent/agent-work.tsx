import { useEffect, useId, useState } from 'react';
import { ArrowUUpLeft } from '@phosphor-icons/react/dist/csr/ArrowUUpLeft';
import { BookOpenText } from '@phosphor-icons/react/dist/csr/BookOpenText';
import { CaretRight } from '@phosphor-icons/react/dist/csr/CaretRight';
import { Crop } from '@phosphor-icons/react/dist/csr/Crop';
import { FileText } from '@phosphor-icons/react/dist/csr/FileText';
import { FolderPlus } from '@phosphor-icons/react/dist/csr/FolderPlus';
import { GitBranch } from '@phosphor-icons/react/dist/csr/GitBranch';
import { Highlighter } from '@phosphor-icons/react/dist/csr/Highlighter';
import { ListBullets } from '@phosphor-icons/react/dist/csr/ListBullets';
import { LockSimpleOpen } from '@phosphor-icons/react/dist/csr/LockSimpleOpen';
import { MagnifyingGlass } from '@phosphor-icons/react/dist/csr/MagnifyingGlass';
import { NotePencil } from '@phosphor-icons/react/dist/csr/NotePencil';
import { PencilSimple } from '@phosphor-icons/react/dist/csr/PencilSimple';
import { Stack } from '@phosphor-icons/react/dist/csr/Stack';
import { WarningCircle } from '@phosphor-icons/react/dist/csr/WarningCircle';
import { Wrench } from '@phosphor-icons/react/dist/csr/Wrench';
import type { AgentToolPart } from '../../models/agent-thread.ts';
import { bareToolName, editorToolFailure } from '../../utils/agent-tools.ts';
import { stepResult, stepWords, workSummary, type WorkRun } from './agent-runs.ts';
import { Swap } from './swap.tsx';
import './agent-work.css';

const GLYPHS: Record<string, typeof Wrench> = {
  search_papers: MagnifyingGlass, find_similar_papers: MagnifyingGlass, get_paper: FileText, get_citation_graph: GitBranch,
  find_open_access: LockSimpleOpen, list_my_lists: ListBullets, get_list: ListBullets, list_my_feeds: Stack, create_feed: Stack,
  create_list: FolderPlus, add_papers_to_list: FolderPlus, highlight_passage: Highlighter, add_note: NotePencil,
  editor_open: FileText, editor_read_file: FileText, editor_read_pdf_page: FileText, editor_crop_pdf_figure: Crop,
  editor_write_file: PencilSimple, editor_replace_text: PencilSimple, editor_replace_lines: PencilSimple,
  editor_build: Wrench, editor_show_in_reader: BookOpenText, offer_reader_version: BookOpenText,
};
const MAX_ARGS_CHARS = 4000;

const clock = (ms: number) => {
  const total = Math.max(1, Math.round(ms / 1000));
  return total < 60 ? `${total} s` : `${Math.floor(total / 60)} min ${total % 60} s`;
};
const span = (parts: AgentToolPart[]) => (parts.length
  ? Math.max(...parts.map(part => part.startedAt + (part.ms ?? 0))) - Math.min(...parts.map(part => part.startedAt)) : 0);

function Step({ part }: { part: AgentToolPart }) {
  const [open, setOpen] = useState(false);
  const [pointer, setPointer] = useState(false);
  const id = useId();
  const Glyph = part.undone ? ArrowUUpLeft : part.state === 'failed' ? WarningCircle : GLYPHS[bareToolName(part.tool)] ?? Wrench;
  const words = stepWords(part);
  const running = part.state === 'running';
  const about = words.about ?? '';
  const right = part.undone ? 'Undone' : running ? '' : part.state === 'failed' ? 'Failed' : part.state === 'stopped' ? 'Stopped' : stepResult(part);
  const failure = editorToolFailure(part);
  return (
    <li className="ag-step" data-state={part.state}>
      <button type="button" className="ag-step-row" aria-expanded={open} aria-controls={id} onClick={event => { setPointer(event.detail > 0); setOpen(value => !value); }}>
        <Glyph size={14} aria-hidden="true" />
        <span className="ag-step-words"><span className={running ? 'ag-shimmer' : undefined}>{running ? words.now : words.done}</span>{about && <span className="ag-step-about">{about}</span>}</span>
        <span className="ag-step-result">{right}</span>
      </button>
      <div className="ag-fold" id={id} data-instant={!pointer || undefined} data-open={open ? '' : undefined} inert={!open}>
        <div className="ag-fold-inner">
          <div className="ag-step-detail">
            <span className="ag-step-tool">{bareToolName(part.tool)}{part.ms !== undefined && <span>{(part.ms / 1000).toFixed(1)} s</span>}</span>
            {failure && <pre tabIndex={0} role="group" aria-label="Error details">{failure}</pre>}
            <pre tabIndex={0} role="group" aria-label="Arguments">{part.input === undefined ? 'No arguments' : JSON.stringify(part.input, null, 2).slice(0, MAX_ARGS_CHARS)}</pre>
          </div>
        </div>
      </div>
    </li>
  );
}

/**
 * One stretch of work as one line of text. While it runs the line says what is being done now, with
 * light passing over the words; when it ends the same line says what was done and how long it took,
 * and opens into the steps.
 */
export function AgentWork({ run, live, stopped }: { run: WorkRun; live: boolean; stopped: boolean }) {
  const [open, setOpen] = useState(false);
  const [pointer, setPointer] = useState(false);
  const id = useId();
  const [began] = useState(() => Date.now());
  const [now, setNow] = useState(began);
  // An answer read back from its file has only its calls' own times.
  const [watched, setWatched] = useState(live);
  if (live && !watched) setWatched(true);
  useEffect(() => {
    if (!live) return;
    const timer = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(timer);
  }, [live]);
  const { parts, transform } = run;
  const running = parts.findLast(part => part.state === 'running');
  const failed = parts.filter(part => part.state === 'failed').length;
  const doing = transform?.state === 'running' && !running ? transform.sentence : running ? stepWords(running).now : 'Thinking';
  const line = live ? doing : stopped ? 'Stopped' : workSummary(run);
  const elapsed = live ? now - began : watched ? Math.max(now - began, span(parts)) : span(parts);
  const steps = parts.length > 0;
  return (
    <div className="ag-work" data-live={live || undefined}>
      <button type="button" className="ag-work-row" aria-expanded={steps ? open : undefined} aria-controls={steps ? id : undefined} disabled={!steps}
        onClick={event => { setPointer(event.detail > 0); setOpen(value => !value); }}>
        <Swap id={line} className="ag-work-line"><span className={live ? 'ag-shimmer' : undefined}>{line}</span></Swap>
        <CaretRight size={11} weight="bold" className="ag-work-caret" aria-hidden="true" />
        <span className="ag-work-time">{failed > 0 && !live && <span className="ag-work-failed">{failed} failed</span>}{(!live || elapsed >= 2000) && elapsed > 0 ? clock(elapsed) : ''}</span>
      </button>
      {steps && (
        <div className="ag-fold" id={id} data-instant={!pointer || undefined} data-open={open ? '' : undefined} inert={!open}>
          <div className="ag-fold-inner"><ol className="ag-steps">{parts.map(part => <Step key={part.id} part={part} />)}</ol></div>
        </div>
      )}
    </div>
  );
}
