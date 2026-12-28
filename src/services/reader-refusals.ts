import type { EditorPublicationCode } from '../models/latex-editor.ts';
import { thisComputer } from './desktop.ts';

/** Why a version was not added: what happened, then what that leaves. */
export interface Refusal {
  reason: string;
  outcome: string;
}

/** `inChat`: the outcome for a version whose text its answer also shows, when it differs. */
const REFUSALS: Partial<Record<EditorPublicationCode, Refusal & { inChat?: string }>> = {
  source_unsupported: { reason: 'This paper’s LaTeX source cannot be changed safely in the Reader.', outcome: 'My version is unchanged.', inChat: 'The text stays in this chat.' },
  build_failed: { reason: 'The paper did not compile with this change.', outcome: 'My version is unchanged.' },
  script_unsupported: { reason: 'This paper’s LaTeX setup cannot typeset this script.', outcome: 'My version is unchanged.' },
  conflict: { reason: 'The paper changed after this was prepared.', outcome: 'Nothing was replaced.' },
  limit: { reason: 'This version passed PaperTok’s time or size limit.', outcome: 'My version is unchanged.' },
  already_added: { reason: 'This version is already in My version.', outcome: 'The paper has changed since.' },
};

/**
 * The words for a refusal, the same in the version's card and in the Reader's notice. `inChat`:
 * the version's text is also in its answer (a translation's is not). A refusal with no entry is
 * said in the session's own words (`offer.error`). A template without Reader text has none: such
 * a paper is added as a PDF.
 */
export function refusalWords(code: EditorPublicationCode, inChat: boolean): Refusal | null {
  if (code === 'paper_does_not_build') {
    return {
      reason: `This paper’s LaTeX source does not compile on ${thisComputer()}.`,
      outcome: inChat ? 'My version cannot be built from it. The text stays in this chat.' : 'My version cannot be built from it.',
    };
  }
  const words = REFUSALS[code];
  if (!words) return null;
  const { reason, outcome, inChat: kept } = words;
  return { reason, outcome: inChat && kept ? kept : outcome };
}
