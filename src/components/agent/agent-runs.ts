import type { AgentPart, AgentReplyMessage, AgentToolPart } from '../../models/agent-thread.ts';
import { AGENT_READER_OFFER_TOOL, AGENT_READER_SERVER } from '../../models/agent-bridge.ts';
import type { AgentWrite } from '../../utils/agent-tools.ts';
import { agentAnnotation, agentWrite, bareToolName, editorSourceWrite, isSourceEdit, replyBlocks, toolAnswer, toolGroupKind, toolSummary } from '../../utils/agent-tools.ts';

// A reply as the panel draws it: its words, and between them each stretch of work as one line with
// what that work left behind. A list made and then filled by three calls is one outcome.

export type TransformBlock = Extract<ReturnType<typeof replyBlocks>[number], { type: 'transform' }>;
export interface WriteOutcome {
  kind: 'list' | 'feed';
  name: string;
  /** Null until the first call has answered. */
  write: AgentWrite | null;
  /** The call that made it, for Undo. */
  madeBy: string;
  undone: boolean;
  /** What Undo deleted, when it can be made again. */
  removed?: Record<string, unknown>;
}
/** `changes` is empty when the calls kept only the sizes of what they wrote. */
export interface SourceEdit { path: string; added: number; removed: number; changes: { id: string; before: string[]; after: string[] }[] }
export interface WorkRun {
  type: 'work';
  key: string;
  parts: AgentToolPart[];
  writes: WriteOutcome[];
  marks: AgentToolPart[];
  edits: SourceEdit[];
  transform?: TransformBlock;
  /** The reader is asked about a version this run prepared: its card belongs here. */
  offers: boolean;
}
type Run = { type: 'text'; key: string; index: number; text: string } | WorkRun;

const field = (input: unknown, name: string) => {
  const value = input && typeof input === 'object' ? (input as Record<string, unknown>)[name] : undefined;
  return typeof value === 'string' && value.trim() ? value.trim() : '';
};
/** Only the lines that differ: an edit often repeats the lines around it. */
function changed(before: string, after: string) {
  const [a, b] = [before ? before.split('\n') : [], after ? after.split('\n') : []];
  while (a.length && b.length && a[0] === b[0]) { a.shift(); b.shift(); }
  while (a.length && b.length && a.at(-1) === b.at(-1)) { a.pop(); b.pop(); }
  return { before: a, after: b };
}

function addWrite(run: WorkRun, runs: readonly Run[], part: AgentToolPart) {
  const tool = bareToolName(part.tool);
  const kind = tool === 'create_list' ? 'list' : tool === 'create_feed' ? 'feed' : null;
  const write = agentWrite(part);
  if (write) {
    // The agent can say something between making a list and filling it.
    const known = runs.flatMap(earlier => (earlier.type === 'work' ? earlier.writes : []))
      .find(outcome => outcome.write?.kind === write.kind && outcome.write.id === write.id);
    if (!known) run.writes.push({ kind: write.kind, name: write.name ?? '', write, madeBy: part.id, undone: Boolean(part.undone), ...(part.removed ? { removed: part.removed } : {}) });
    // A later call reports the same list with its new count; the call that made it still owns Undo.
    else known.write = { ...write, created: known.write?.created ?? write.created };
  } else if (kind && part.state === 'running') run.writes.push({ kind, name: field(part.input, 'name'), write: null, madeBy: part.id, undone: false });
}

function addEdit(run: WorkRun, part: AgentToolPart) {
  const saved = editorSourceWrite(part);
  if (!saved?.saved) return;
  const { before, after } = changed(field(part.input, 'oldText'), field(part.input, 'newText') || field(part.input, 'content'));
  let edit = run.edits.find(known => known.path === saved.path);
  if (!edit) run.edits.push(edit = { path: saved.path, added: 0, removed: 0, changes: [] });
  edit.added += after.length;
  edit.removed += before.length;
  if (before.length || after.length) edit.changes.push({ id: part.id, before, after });
}

export function replyRuns(parts: AgentPart[], status: AgentReplyMessage['status']): Run[] {
  const runs: Run[] = [];
  const work = (): WorkRun => {
    const last = runs.at(-1);
    if (last?.type === 'work') return last;
    const run: WorkRun = { type: 'work', key: `run-${runs.length}`, parts: [], writes: [], marks: [], edits: [], offers: false };
    runs.push(run);
    return run;
  };
  for (const block of replyBlocks(parts, status)) {
    if (block.type === 'text') runs.push({ type: 'text', key: `run-${runs.length}`, index: block.index, text: block.part.text });
    else if (block.type === 'transform') work().transform = block;
    else for (const part of block.type === 'group' ? block.parts : [block.part]) {
      const run = work();
      run.parts.push(part);
      if (toolGroupKind(part) === 'annotations') run.marks.push(part);
      else if (toolGroupKind(part) === 'editor') addEdit(run, part);
      else if (part.server === AGENT_READER_SERVER && bareToolName(part.tool) === AGENT_READER_OFFER_TOOL) run.offers = true;
      else addWrite(run, runs, part);
    }
  }
  return runs;
}

const plural = (count: number, one: string, many = `${one}s`) => `${count} ${count === 1 ? one : many}`;
const file = (part: AgentToolPart) => field(part.input, 'path').split('/').at(-1) ?? '';
const pageNumber = (part: AgentToolPart) => {
  const value = part.input && typeof part.input === 'object' ? (part.input as Record<string, unknown>).page : undefined;
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 ? value : null;
};

/** What one call does, in the reader's words: while it runs, once it is done, and what it was about. */
export function stepWords(part: AgentToolPart): { now: string; done: string; about?: string } {
  const tool = bareToolName(part.tool);
  const answer = toolAnswer(part.result);
  const count = (name: string) => (Array.isArray(answer?.[name]) ? (answer[name] as unknown[]).length : 0);
  if (part.server === AGENT_READER_SERVER) switch (tool) {
    case 'highlight_passage': return { now: 'Highlighting the paper', done: 'Highlighted a passage', about: agentAnnotation(part)?.quote };
    case 'add_note': return { now: 'Writing a note', done: 'Added a note', about: agentAnnotation(part)?.quote };
    case 'editor_open': return { now: 'Opening the source', done: 'Opened the source' };
    case 'editor_read_file': return { now: `Reading ${file(part)}`, done: `Read ${file(part)}` };
    case 'editor_read_pdf_page': {
      const page = pageNumber(part);
      return { now: page ? `Reading PDF page ${page}` : 'Reading a PDF page', done: page ? `Read PDF page ${page}` : 'Read a PDF page' };
    }
    case 'editor_crop_pdf_figure': {
      const id = field(part.input, 'id');
      return { now: id ? `Cropping figure ${id}` : 'Cropping a figure', done: id ? `Cropped figure ${id}` : 'Cropped a figure' };
    }
    case 'editor_write_file':
    case 'editor_replace_text':
    case 'editor_replace_lines': return { now: `Editing ${file(part)}`, done: `Edited ${file(part)}` };
    case 'editor_build': return { now: 'Building the PDF', done: 'Built the PDF' };
    case 'editor_show_in_reader': return { now: 'Showing it in the Reader', done: 'Showed it in the Reader' };
    case AGENT_READER_OFFER_TOOL: return { now: 'Preparing the version', done: 'Prepared the version' };
  }
  if (part.server === 'papertok') switch (tool) {
    case 'search_papers': return { now: 'Searching papers', done: 'Searched papers', about: field(part.input, 'query') };
    case 'get_paper': return { now: 'Looking up a paper', done: 'Looked up a paper' };
    case 'find_similar_papers': return { now: 'Finding similar papers', done: 'Found similar papers' };
    case 'get_citation_graph': return { now: 'Following the citations', done: 'Followed the citations' };
    case 'find_open_access': return { now: 'Checking open access', done: 'Checked open access' };
    case 'list_my_lists': case 'get_list': return { now: 'Reading your lists', done: 'Read your lists' };
    case 'list_my_feeds': return { now: 'Reading your feeds', done: 'Read your feeds' };
    case 'create_list': return { now: 'Creating the list', done: 'Created a list', about: count('added') ? plural(count('added'), 'paper') : undefined };
    case 'add_papers_to_list': return { now: 'Adding papers', done: count('added') ? `Added ${plural(count('added'), 'paper')}` : 'Added papers' };
    case 'create_feed': return { now: 'Creating the feed', done: 'Created a feed' };
  }
  const name = tool.replaceAll('_', ' ').toLowerCase();
  return { now: `Using ${name}`, done: `Used ${name}` };
}

/** How many papers a finished call returned, or nothing for one that returns none. */
export const stepResult = (part: AgentToolPart) => /^\d+ papers?(?= · |$)/.exec(toolSummary(part))?.[0] ?? '';

/** One line for the finished stretch: what was done, each thing once, in order. */
export function workSummary({ parts, marks, transform }: WorkRun): string {
  const said: string[] = [];
  const edited = new Set(parts.filter(part => isSourceEdit(part) && part.state !== 'failed').map(part => field(part.input, 'path')));
  const pdfPages = new Set(parts
    .filter(part => part.server === AGENT_READER_SERVER && bareToolName(part.tool) === 'editor_read_pdf_page' && part.state !== 'failed')
    .map(part => String(pageNumber(part) ?? part.id)));
  const croppedFigures = new Set(parts
    .filter(part => part.server === AGENT_READER_SERVER && bareToolName(part.tool) === 'editor_crop_pdf_figure' && part.state !== 'failed')
    .map(part => field(part.input, 'id') || part.id));
  for (const part of parts) {
    if (part.state === 'failed') continue;
    const tool = bareToolName(part.tool);
    const words = marks.includes(part) ? 'highlighted the paper'
      : isSourceEdit(part) ? `edited ${plural(edited.size, 'file')}`
        : part.server === AGENT_READER_SERVER && tool === 'editor_read_pdf_page' ? `read ${plural(pdfPages.size, 'PDF page')}`
          : part.server === AGENT_READER_SERVER && tool === 'editor_crop_pdf_figure' ? `cropped ${plural(croppedFigures.size, 'figure')}`
            : ['editor_open', 'editor_read_file'].includes(tool) ? 'read the source'
              : tool === 'add_papers_to_list' || tool === AGENT_READER_OFFER_TOOL ? ''
                : stepWords(part).done;
    const phrase = words && words[0].toLowerCase() + words.slice(1);
    if (phrase && !said.includes(phrase)) said.push(phrase);
  }
  if (transform?.state === 'done') said.unshift(transform.language ? 'translated the paper' : 'rewrote the paper');
  const line = said.length > 1 ? `${said.slice(0, -1).join(', ')} and ${said.at(-1)}` : said[0] ?? 'worked';
  return line[0].toUpperCase() + line.slice(1);
}
