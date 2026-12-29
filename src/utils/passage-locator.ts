import { FORMULA, lettersOf } from '../components/pdf/agent-passage.ts';
import type { Block, Inline } from './full-text.ts';

// The published text as the letters an agent's passage is compared with, each formula one mark.

/** Fewer letters than this match too much of any paper to be a passage. */
const MIN_LETTERS = 12;
export const enoughLetters = (needle: string) => needle.replaceAll(FORMULA, '').length >= MIN_LETTERS;

const FORMULAS = new RegExp(`${FORMULA}+`, 'g');

/** The text of inline content as a reader sees it, each formula a mark; citations, cross-references and note marks left out. */
function inlineText(inlines: Inline[]): string {
  let out = '';
  for (const item of inlines) {
    switch (item.t) {
      // A formula mark typed into the text is no formula.
      case 'text': out += item.text.replaceAll(FORMULA, ' '); break;
      case 'break': out += ' '; break;
      case 'math':
      case 'formula-image': out += FORMULA; break;
      case 'ref': break;
      case 'em':
      case 'strong':
      case 'sup':
      case 'sub':
      case 'code':
      case 'link':
      case 'highlight':
      case 'language': out += inlineText(item.children); break;
      default: return item satisfies never;
    }
  }
  return out;
}

/** The text of a block as a reader sees it; figures and tables stay where the document has them, so they give none. */
function blockText(block: Block): string {
  switch (block.t) {
    case 'heading':
    case 'p': return inlineText(block.children);
    case 'equation': return FORMULA;
    case 'list': return block.items.map((item, index) => {
      const blocks = block.itemBlocks?.[index];
      return blocks ? blocks.map(blockText).join(' ') : inlineText(item);
    }).join(' ');
    case 'pdf-only':
    case 'figure':
    case 'table': return '';
    default: return block satisfies never;
  }
}

/** The letters of a block, read as latex-letters.ts reads a passage. */
export const blockLetters = (block: Block) => blockText(block).split(FORMULA).map(lettersOf).join(FORMULA);

/** The letters of blocks one after another, formulas side by side one mark, also across blocks. */
export const documentLetters = (blocks: Block[]) => blocks.map(blockLetters).join('').replace(FORMULAS, FORMULA);
