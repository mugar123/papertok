import type { EditorDetectedLanguages } from '../models/latex-editor.ts';
import { blockInlines, type Block, type FullText, type Inline } from './full-text.ts';

type Detector = (texts: string[]) => Promise<EditorDetectedLanguages>;

function unmarkedText(content: Inline[]): string {
  return content.map(item => {
    if (item.t === 'text') return item.text;
    if (item.t === 'break') return '\n';
    if (item.t === 'language' || item.t === 'code' || (item.t === 'ref' && item.cites)) return '';
    return 'children' in item ? unmarkedText(item.children) : '';
  }).join('');
}

function sample(content: Inline[]) {
  const text = unmarkedText(content).replace(/\s+/gu, ' ').trim();
  let length = 0;
  let result = '';
  // Rust's bound counts Unicode scalar values, not UTF-16 code units.
  for (const character of text) {
    if (length++ === 2_500) break;
    result += character;
  }
  return /\p{L}/u.test(result) ? result : '';
}

const join = (runs: Inline[][]): Inline[] => runs.flatMap((run, index) => index ? [{ t: 'text' as const, text: '\n' }, ...run] : run);

function listLanguages(blocks: Block[], inherited?: string) {
  for (const block of blocks) {
    if (block.t !== 'list' || !block.itemBlocks) continue;
    const lang = block.lang ?? inherited;
    for (const item of block.itemBlocks) listLanguages(item, lang);
    block.items = block.itemBlocks.map(item => join(item.map(child => {
      const content = join(blockInlines(child));
      const language = child.lang ?? lang;
      return language && content.length ? [{ t: 'language', lang: language, children: content }] : content;
    })));
  }
}

/** Adds languages recognized on this Mac; failures leave unmarked passages unknown and readable. */
export async function enrichEditorDocumentLanguages(doc: FullText, detect: Detector, isCurrent: () => boolean = () => true): Promise<void> {
  if (doc.source !== 'editor' || !isCurrent()) return;
  const passages: { text: string; apply: (lang: string) => void }[] = [];
  const add = (content: Inline[], apply: (lang: string) => void) => {
    const text = sample(content);
    if (text) passages.push({ text, apply });
  };
  const visit = (blocks: Block[], inherited?: string) => {
    for (const block of blocks) {
      const lang = block.lang ?? inherited;
      if (block.t === 'heading' || block.t === 'p') {
        if (!lang) add(block.children, detected => { block.lang = detected; });
      } else if (block.t === 'list') {
        if (block.itemBlocks) block.itemBlocks.forEach(item => visit(item, lang));
        else if (!lang) block.items.forEach((item, index) => add(item, detected => {
          block.items[index] = [{ t: 'language', lang: detected, children: item }];
        }));
      }
    }
  };
  const blocks = [...(doc.title ? [doc.title] : []), ...doc.abstract, ...doc.body];
  visit(blocks, doc.lang);
  const detected: { apply: (lang: string) => void; lang: string }[] = [];
  for (let index = 0; index < passages.length; index += 64) {
    if (!isCurrent()) return;
    const batch = passages.slice(index, index + 64);
    let languages: EditorDetectedLanguages;
    try {
      languages = await detect(batch.map(passage => passage.text));
    } catch {
      // The document stays available when local recognition is unavailable.
      break;
    }
    if (!isCurrent()) return;
    if (!Array.isArray(languages) || languages.length !== batch.length) break;
    languages.forEach((lang, offset) => {
      if (typeof lang === 'string' && !['und', 'zxx'].includes(lang) && /^[a-zA-Z]{2,8}(?:-[a-zA-Z0-9]{1,8})*$/.test(lang)) {
        detected.push({ apply: batch[offset].apply, lang });
      }
    });
  }
  if (!isCurrent()) return;
  detected.forEach(({ apply, lang }) => apply(lang));
  listLanguages(blocks, doc.lang);
}
