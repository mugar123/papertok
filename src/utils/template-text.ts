import { escapeText } from './reader-version-latex.ts';

// Text for a file somebody else set up. The paper may be read as Latin-1, may load no symbol
// package and may keep LaTeX's oldest font encoding, so everything is written in ASCII with
// commands the format itself defines.

const ACCENTS: Record<string, string> = {
  '\u0300': '`', '\u0301': "'", '\u0302': '^', '\u0303': '~', '\u0304': '=', '\u0306': 'u', '\u0307': '.', '\u0308': '"',
  '\u030a': 'r', '\u030b': 'H', '\u030c': 'v', '\u0323': 'd', '\u0327': 'c', '\u0331': 'b',
};
/** LaTeX always declares T1, whose fonts have the letters the default encoding lacks. */
const inT1 = (command: string) => `{\\fontencoding{T1}\\selectfont${command}}`;
const LETTERS: Record<string, string> = {
  ß: '{\\ss}', æ: '{\\ae}', Æ: '{\\AE}', œ: '{\\oe}', Œ: '{\\OE}', ø: '{\\o}', Ø: '{\\O}', ł: '{\\l}', Ł: '{\\L}', ı: '{\\i}',
  đ: inT1('\\dj'), Đ: inT1('\\DJ'), ð: inT1('\\dh'), Ð: inT1('\\DH'), þ: inT1('\\th'), Þ: inT1('\\TH'), ŋ: inT1('\\ng'), Ŋ: inT1('\\NG'),
  '«': inT1('\\guillemotleft'), '»': inT1('\\guillemotright'), '‹': inT1('\\guilsinglleft'), '›': inT1('\\guilsinglright'),
  '„': inT1('\\quotedblbase'), '‚': inT1('\\quotesinglbase'),
  '“': '``', '”': "''", '‘': '`', '’': "'", '‟': '``', '‛': '`', '–': '--', '—': '---', '―': '---', '‐': '-', '‑': '-', '‒': '--',
  '…': '\\ldots{}', '¡': '!`', '¿': '?`', '†': '\\dag{}', '‡': '\\ddag{}', '§': '\\S{}', '¶': '\\P{}', '£': '\\pounds{}', '€': '\\texteuro{}',
  ª: '\\textordfeminine{}', º: '\\textordmasculine{}', '‰': '\\textperthousand{}', '¢': '\\textcent{}', '¥': '\\textyen{}',
  '\u00a0': '~', '\u202f': '~', '\u2009': '\\,', '\u200a': '\\,', '\u2006': '\\,', '\u2002': ' ', '\u2003': ' ', '\u2004': ' ', '\u2005': ' ', '\u2028': ' ', '\u2029': ' ',
  // The class draws its own end of proof, and a soft hyphen or a joiner prints nothing.
  '∎': '', '□': '', '\u00ad': '', '\u200b': '', '\u200c': '', '\u200d': '', '\u2060': '', '\u2061': '', '\u2062': '', '\u2063': '', '\ufeff': '', '\ufe0e': '', '\ufe0f': '',
};

/** `value` in LaTeX any paper can set, or null when it has a script its fonts do not. */
export function templateText(value: string): string | null {
  let out = '';
  for (const char of value.normalize('NFC')) {
    const letter = LETTERS[char];
    if (letter !== undefined) { out += letter; continue; }
    const escaped = escapeText(char, true);
    if (/^[\x20-\x7e]*$/.test(escaped)) { out += escaped; continue; }
    const [base, ...marks] = char.normalize('NFD');
    if (marks.length && /[A-Za-z]/.test(base) && marks.every(mark => ACCENTS[mark] || mark === '\u0328')) {
      const accented = marks.reduce((inner, mark) => (mark === '\u0328' ? inT1(`\\k{${inner}}`) : `\\${ACCENTS[mark]}{${inner}}`), base === 'i' && marks[0] !== '\u0328' ? '\\i' : base);
      out += `{${accented}}`;
      continue;
    }
    // A ligature, a superscript digit or a full-width letter has a plain form.
    const simple = char.normalize('NFKC');
    if (simple === char || !/^[\x20-\x7e]+$/.test(simple)) return null;
    const raised = /^[²³¹⁰⁴-⁹⁺⁻ⁿ]$/.test(char) ? 'textsuperscript' : /^[₀-₉₊₋]$/.test(char) ? 'textsubscript' : '';
    out += raised ? `\\${raised}{${escapeText(simple)}}` : escapeText(simple);
  }
  return out;
}
