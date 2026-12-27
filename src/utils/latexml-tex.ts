/** LaTeXML's TeX in the dialect KaTeX reads: three spellings KaTeX refuses, rewritten. */
export function latexmlTex(alttext: string | null | undefined) {
  return (alttext || '').replace(/\s+/g, ' ').trim()
    .replace(/\\begin\{array\}\[[^[\]]*\]/g, '\\begin{array}')
    .replace(/\\mbox(?![a-zA-Z])/g, '\\text')
    .replace(/\\lx@sectionsign/g, '\\S') || undefined;
}
