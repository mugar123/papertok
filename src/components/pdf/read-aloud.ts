import { abstractPassage, bodyPassage } from '../../utils/full-text.ts';
import type { Block, FullText, Inline } from '../../utils/full-text.ts';
import { plainScientificText } from '../../utils/plain-scientific-text.ts';

/** One request's worth of speech: a passage of the paper, or part of a long one. */
export interface SpokenPassage {
  /** The `data-passage` of the block it reads, so the reader can mark and scroll to it. */
  passage: string;
  utterances: string[];
  /** The heading read before the passage, as its first utterance; it is not in the passage's block. */
  heading?: string;
  /** An empty language is unknown. An omitted language inherits the document’s. */
  lang?: string;
}

export interface ReadAloudDocument {
  /** Account, paper and selected revision. A different key ends the previous speech session. */
  key: string;
  lang?: string;
  /** Private edited text uses only an installed voice, without contacting the audio service. */
  localOnly: boolean;
}

export const passageText = (item: SpokenPassage) => item.utterances.join(' ');

/** The most characters the Worker accepts in one request: `MAX_PARAGRAPH_CHARS` in `worker/read-aloud-tts.ts`. */
const MAX_REQUEST_CHARS = 3_000;
/** Below `MAX_REQUEST_CHARS`, so a long paragraph is sent in parts. */
const MAX_PART_CHARS = 2_500;
const FORMULA_OMITTED = 'Formula omitted.';

/**
 * Announce a display formula at the end of the last request, or in a new request
 * for the same passage when the notice would take the last one past the Worker's
 * limit. The cap is the Worker's, not `MAX_PART_CHARS`, so a request the Worker
 * accepts is never split, and keeps its cached audio, which is keyed by its text.
 */
function omitFormula(queue: SpokenPassage[]) {
  const last = queue.at(-1);
  if (!last) return;
  if (passageText(last).length + 1 + FORMULA_OMITTED.length <= MAX_REQUEST_CHARS) last.utterances.push(FORMULA_OMITTED);
  else queue.push({ passage: last.passage, utterances: [FORMULA_OMITTED], ...(last.lang !== undefined ? { lang: last.lang } : {}) });
}

/** The words of a run of inline content, without citation marks or pictured formulas. */
export function spokenInlines(content: Inline[]): string {
  return content.map((item) => {
    switch (item.t) {
      case 'text': return item.text;
      case 'break': return '\n';
      case 'math': return item.tex ? plainScientificText(`$${item.tex}$`) : 'formula';
      case 'formula-image': return '';
      case 'ref': return item.cites ? '' : spokenInlines(item.children);
      default: return spokenInlines(item.children);
    }
  }).join('');
}

// A citation's brackets with nothing left in them but its separators, as "[, ]" or "(;)", go with it.
const tidy = (text: string) => text.replace(/\s*(\([\s,;]*\)|\[[\s,;]*\])/g, '').replace(/\s+/g, ' ').replace(/\s+([,.;:)])/g, '$1').trim();

const sentenceSegmenter = typeof Intl.Segmenter === 'function'
  ? new Intl.Segmenter('en', { granularity: 'sentence' })
  : null;

function sentences(text: string) {
  if (!sentenceSegmenter) return text ? [text] : [];
  return [...sentenceSegmenter.segment(text)]
    .map(part => part.segment.trim())
    .filter(Boolean);
}

/** A sentence too long for one request, cut between words. */
function pieces(line: string) {
  const out: string[] = [];
  let rest = line;
  while (rest.length > MAX_PART_CHARS) {
    const space = rest.lastIndexOf(' ', MAX_PART_CHARS);
    let cut = space > 0 ? space : MAX_PART_CHARS;
    if (/[\uD800-\uDBFF]/.test(rest[cut - 1]) && /[\uDC00-\uDFFF]/.test(rest[cut])) cut -= 1;
    out.push(rest.slice(0, cut));
    rest = rest.slice(cut).trimStart();
  }
  return [...out, rest];
}

/** Sentences grouped into parts that each fit one request. */
function parts(lines: string[]) {
  const out: string[][] = [[]];
  let length = 0;
  for (const line of lines.flatMap(pieces)) {
    if (length > 0 && length + line.length + 1 > MAX_PART_CHARS) {
      out.push([]);
      length = 0;
    }
    out[out.length - 1].push(line);
    length += line.length + 1;
  }
  return out.filter(group => group.length > 0);
}

/** Preserve explicit language changes through emphasis, links and list items. */
function spokenRuns(content: Inline[], lang?: string) {
  const runs: { text: string; lang?: string }[] = [];
  const append = (text: string, language?: string) => {
    if (!text) return;
    const previous = runs.at(-1);
    if (previous && previous.lang === language) previous.text += text;
    else runs.push({ text, lang: language });
  };
  const read = (items: Inline[], language?: string) => {
    for (const item of items) {
      switch (item.t) {
        case 'language': read(item.children, item.lang); break;
        case 'text': case 'break': case 'math': case 'formula-image': append(spokenInlines([item]), language); break;
        case 'ref': if (!item.cites) read(item.children, language); break;
        default: read(item.children, language);
      }
    }
  };
  read(content, lang);
  const spoken: typeof runs = [];
  let prefix = '';
  for (const run of runs) {
    const previous = spoken.at(-1);
    // Punctuation around a translated span belongs to its words, not to another voice.
    if (/^[\s.,;:!?()[\]{}"“”‘’'—–-]*$/u.test(run.text)) {
      if (previous) previous.text += run.text;
      else prefix += run.text;
      continue;
    }
    if (previous && previous.lang === run.lang) previous.text += prefix + run.text;
    else spoken.push({ ...run, text: prefix + run.text });
    prefix = '';
  }
  return spoken;
}

export interface ReadAloudChapter {
  number: string;
  title: string;
  /** Index of its first passage in the queue. */
  first: number;
}

/**
 * What reading the paper aloud says, in order: the abstract when it is shown,
 * then the body's prose and lists. Headings are spoken before what follows them
 * and start a chapter; a display formula is announced once instead of read;
 * figures, tables, citation marks, notes and references are left out.
 */
export function fullTextListen(doc: Pick<FullText, 'abstract' | 'body' | 'leftOut' | 'lang'> & Partial<Pick<FullText, 'source' | 'sourceUrl' | 'passages'>>, { withAbstract }: { withAbstract: boolean }) {
  const queue: SpokenPassage[] = [];
  const chapters: ReadAloudChapter[] = [];
  const headings: { number: string; title: string; text: string; lang?: string; passage: string }[] = [];
  const speakHeadings = (target?: string, proseLanguage?: string) => {
    let heading = '';
    for (const [index, item] of headings.entries()) {
      const { number, title, text, lang, passage } = item;
      heading = heading ? `${heading} ${text}` : text;
      // Headings can share a paragraph's target. Without prose each has its own.
      const next = headings[index + 1];
      if (target && next && next.lang === lang) continue;
      chapters.push({ number, title, first: queue.length });
      if (target && !next && lang === proseLanguage) break;
      queue.push({ passage: target ?? passage, utterances: [heading], heading, ...(lang !== undefined ? { lang } : {}) });
      heading = '';
    }
    headings.length = 0;
    return heading;
  };
  let formulas = 0;

  const read = (blocks: Block[], passage: (index: number) => string) => blocks.forEach((block, index) => {
    if (block.t === 'pdf-only') return;
    if (block.t === 'heading') {
      const title = tidy(spokenInlines(block.children));
      if (!title) return;
      const number = block.label?.replace(/\.$/, '') ?? '';
      const spoken = number ? `${number}. ${title}.` : `${title}.`;
      const lang = block.lang ?? spokenRuns(block.children)[0]?.lang ?? doc.lang;
      headings.push({ number, title, text: spoken, lang, passage: passage(index) });
      return;
    }
    if (block.t === 'equation') {
      if (headings.length || queue.length === 0) formulas += 1;
      else omitFormula(queue);
      return;
    }
    if (block.t !== 'p' && block.t !== 'list') return;
    const content = block.t === 'p' ? block.children
      : block.items.flatMap((item, index) => index ? [{ t: 'text' as const, text: '. ' }, ...item] : item);
    for (const run of spokenRuns(content, block.lang)) {
      const text = tidy(run.text);
      if (!text) continue;
      const lang = run.lang;
      const said = speakHeadings(passage(index), lang ?? doc.lang);
      const lines = [...(said ? [said] : []), ...Array<string>(formulas).fill(FORMULA_OMITTED), ...sentences(text)];
      formulas = 0;
      for (const [part, group] of parts(lines).entries()) {
        queue.push({ passage: passage(index), utterances: group, ...(lang !== undefined ? { lang } : {}), ...(part === 0 && said ? { heading: said } : {}) });
      }
    }
  });

  if (withAbstract && doc.abstract.length > 0) {
    chapters.push({ number: '', title: 'Abstract', first: 0 });
    read(doc.abstract, index => abstractPassage(doc, index));
  }
  read(doc.body, index => bodyPassage(doc, index));
  speakHeadings();
  for (let count = 0; count < formulas; count += 1) omitFormula(queue);
  return { queue, chapters: chapters.filter((chapter, index) => chapter.first < queue.length && chapter.first !== chapters[index + 1]?.first) };
}

/** Minutes and seconds, as a player shows them. */
export function clock(seconds: number) {
  const [minutes, rest] = minutesAndSeconds(seconds);
  return `${minutes}:${String(rest).padStart(2, '0')}`;
}

/** The same time in words, for a screen reader: "3 min 7 s". */
export function spokenClock(seconds: number) {
  const [minutes, rest] = minutesAndSeconds(seconds);
  return `${minutes} min ${rest} s`;
}

function minutesAndSeconds(seconds: number) {
  const whole = Math.max(0, Math.floor(seconds));
  return [Math.floor(whole / 60), whole % 60] as const;
}

/** The voice speaks about this many characters a second, until a clip's real length is known. */
export const CHARS_PER_SECOND = 15;

/**
 * Where each passage and chapter sits in the listen, in seconds: the clip's own
 * length once it has arrived, and an estimate from the length of the text until then.
 */
export function readAloudTimeline(
  queue: readonly SpokenPassage[],
  chapters: readonly ReadAloudChapter[],
  measured: (item: SpokenPassage) => number | undefined = () => undefined,
) {
  let clock = 0;
  const passages = queue.map((item) => {
    const start = clock;
    clock += measured(item) ?? Math.max(2, Math.round(item.utterances.join(' ').length / CHARS_PER_SECOND));
    return { start, end: clock };
  });
  const starts = chapters.length > 0 && chapters[0].first === 0 ? chapters : [{ number: '', title: 'Introduction', first: 0 }, ...chapters];
  const parts = starts.map((chapter, index) => ({
    number: chapter.number,
    title: chapter.title,
    start: passages[chapter.first]?.start ?? clock,
    end: index + 1 < starts.length ? passages[starts[index + 1].first]?.start ?? clock : clock,
  }));
  return { passages, chapters: parts, duration: clock };
}

export type ReadAloudTimeline = ReturnType<typeof readAloudTimeline>;

/** The passage a moment in the listen falls in, and how far into it. */
export function locateInListen(timeline: ReadAloudTimeline, seconds: number) {
  const { passages } = timeline;
  const found = passages.findIndex(passage => seconds < passage.end);
  const index = found === -1 ? passages.length - 1 : found;
  const { start, end } = passages[index];
  return { index, fraction: Math.min(1, Math.max(0, (seconds - start) / (end - start))) };
}

export function chapterAt(timeline: ReadAloudTimeline, seconds: number) {
  return timeline.chapters.find(chapter => seconds < chapter.end) ?? timeline.chapters[timeline.chapters.length - 1];
}

/** `visible` is the range of passages on screen, or null when reading starts from the top. */
export function readAloudStart(paused: number | null, visible: { first: number; last: number } | null) {
  if (!visible) return paused ?? 0;
  return paused !== null && paused >= visible.first && paused <= visible.last ? paused : visible.first;
}

/** ElevenLabs' timings of a passage, as the Worker stores them: one start per character. */
export interface CharacterTimings { characters: string[]; character_start_times_seconds: number[] }

/** The words of a text, as [start, end) character offsets. */
export function wordSpans(text: string): Array<[number, number]> {
  return [...text.matchAll(/\S+/g)].map(match => [match.index, match.index + match[0].length]);
}

/** When each word starts, from the character timings, or null when they are not this text's. */
export function wordStarts(text: string, timings: CharacterTimings | null) {
  if (!timings || timings.characters.join('') !== text) return null;
  return wordSpans(text).map(([start]) => timings.character_start_times_seconds[start]);
}

/**
 * About how long a word takes to say, in letters of ordinary speech. A voice spells a symbol, a
 * lone letter, a short capitalised name or a token with digits or signs out one character at a
 * time ("K t c", "SU(2)", "x^2"), each about as long as a short word, and pauses after a comma
 * or a full stop.
 */
function spokenLength(word: string) {
  const bare = word.replace(/[.,;:!?)\]"'’”]+$/, '').replace(/^[("'‘“[]+/, '');
  const symbolic = /[\d=+^_/<>|∑∫√≤≥±×·−∈∞]|[\u0370-\u03ff]/.test(bare);
  const capitalized = bare[0] + bare.slice(1).toLowerCase();
  const shortName = /^[A-Z][A-Za-z]{0,3}$/.test(bare) && bare !== capitalized;
  const spelled = bare.length <= 1 || symbolic || shortName;
  const pause = /[.!?:;]["'’”)]*$/.test(word) ? 4 : /,["'’”)]*$/.test(word) ? 2 : 0;
  return (spelled ? Math.max(1, bare.length) * 3 : bare.length) + 1 + pause;
}

/**
 * The word being spoken: by its timing when the clip's seconds and the timings
 * are known; for a clip without timings, by how far through its spoken length
 * the clip has played; for the browser's voice, which tells how far through the
 * text it is, by that.
 */
export function spokenWordAt(text: string, starts: number[] | null, { seconds, fraction }: { seconds: number | null; fraction: number }) {
  if (starts && seconds !== null) {
    let index = 0;
    while (index + 1 < starts.length && starts[index + 1] <= seconds) index += 1;
    return index;
  }
  const spans = wordSpans(text);
  if (seconds !== null && spans.length) {
    const lengths = spans.map(([start, end]) => spokenLength(text.slice(start, end)));
    let at = fraction * lengths.reduce((sum, length) => sum + length, 0);
    for (const [index, length] of lengths.entries()) {
      if (at < length) return index;
      at -= length;
    }
    return spans.length - 1;
  }
  const at = fraction * text.length;
  const found = spans.findIndex(([, end]) => at < end);
  return found === -1 ? spans.length - 1 : found;
}
