import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMParser } from 'linkedom';
import { parseHTML } from 'linkedom/worker';
import { abstractPassage, blockInlines, bodyPassage, captionSearchText, citationFacts, jatsTex, parseArxivHtml, parseJats, plainText, referenceSearchTitle } from './full-text.ts';
import { latexmlTex } from './latexml-tex.ts';
import type { FullText } from './full-text.ts';
import { planFullPaperTranslation } from './full-paper-translation.ts';

// Captured: the array alttext (1512.03385), the Attention formula and the
// "CoRR, abs/1409.0473, 2014." line (1706.03762), the Tian citation
// (PMC10756882), and the title page of 2611.23053 with its text shortened.
// Synthetic: the \mbox, \mboxed and \lx@sectionsign formulas, the blank and
// null inputs, the tex-math wrappers, the BERT line, the citation with no
// year, and every paper after the first, written in the shapes arXiv renders:
// an introduction first, results first, a letter, an abstract set as a section.

test('affiliation fields discard grouped email addresses without leaving username fragments', () => {
  const html = '<article class="ltx_document"><div class="ltx_authors">'
    + '<span class="ltx_role_affiliation"><span class="ltx_contact_name">Affiliation: </span>Example Institute</span>'
    + '<span class="ltx_role_affiliation"><span class="ltx_contact_name">Affiliation: </span>{first, second, third}@example.org, fourth@example.org</span>'
    + '</div><section><p>A paper body.</p></section></article>';
  const doc = parseArxivHtml(html, 'https://arxiv.org/html/2611.15729', source => parseHTML(source).document);
  assert.deepEqual(doc?.affiliations, ['Example Institute']);
});

test('rewrites the three LaTeXML spellings KaTeX refuses, and leaves the rest', () => {
  assert.equal(
    latexmlTex('\\left[\\begin{array}[]{c}\\text{3$\\times$3, 64}\\end{array}\\right]'),
    '\\left[\\begin{array}{c}\\text{3$\\times$3, 64}\\end{array}\\right]',
  );
  assert.equal(latexmlTex('\\mbox{if }x>0'), '\\text{if }x>0');
  assert.equal(latexmlTex('\\mboxed{x}'), '\\mboxed{x}');
  assert.equal(latexmlTex('\\lx@sectionsign 3'), '\\S 3');
  assert.equal(latexmlTex('\\mathrm{Attention}(Q,K,V)'), '\\mathrm{Attention}(Q,K,V)');
  assert.equal(latexmlTex('  '), undefined);
  assert.equal(latexmlTex(null), undefined);
});

test('takes the formula out of a JATS tex-math document and its delimiters', () => {
  assert.equal(
    jatsTex('\\documentclass[12pt]{minimal}\\usepackage{amsmath}\\begin{document}$$E = mc^2$$\\end{document}'),
    'E = mc^2',
  );
  assert.equal(jatsTex('\\[ \\frac{a}{b} \\]'), '\\frac{a}{b}');
  assert.equal(jatsTex('x_i'), 'x_i');
  assert.equal(jatsTex(''), undefined);
});

test('reads year, DOI and arXiv id from a citation line, not mistaking an arXiv id for a year', () => {
  assert.deepEqual(
    citationFacts('Jacob Devlin et al. BERT: Pre-training of deep bidirectional transformers. In NAACL, 2019. arXiv:1810.04805'),
    { year: '2019', doi: undefined, arxiv: '1810.04805' },
  );
  assert.deepEqual(
    citationFacts('Tian J. Reversible data embedding using a difference expansion. IEEE Trans. 2003;13(8):890–896. doi: 10.1109/TCSVT.2003.815962.'),
    { year: '2003', doi: '10.1109/TCSVT.2003.815962', arxiv: undefined },
  );
  assert.deepEqual(citationFacts('CoRR, abs/1409.0473, 2014.'), { year: '2014', doi: undefined, arxiv: '1409.0473' });
  assert.deepEqual(citationFacts('In Proceedings, pages 3-10.'), { year: undefined, doi: undefined, arxiv: undefined });
  // An archive's own id, as physics cites it (captured, 2611.34213).
  assert.deepEqual(
    citationFacts('Super-Kamiokande Collaboration, Y. Fukuda et al., “Evidence for oscillation of atmospheric neutrinos,” Phys. Rev. Lett. 81 (1998) 1562–1567, [arXiv:hep-ex/9807003].'),
    { year: '1998', doi: undefined, arxiv: 'hep-ex/9807003' },
  );
  // Synthetic: an `abs/` path outside arXiv, and digits running past an id, name no arXiv id.
  assert.equal(citationFacts('Nucl. Phys. B 125 (1977) 1, https://www.sciencedirect.com/science/article/abs/pii/0550321377903844.').arxiv, undefined);
  assert.equal(citationFacts('See https://example.org/abs/notes/2019123 for the notes.').arxiv, undefined);
  assert.equal(citationFacts('Preprint, arXiv:cond-mat/9912345678.').arxiv, undefined);
  assert.equal(citationFacts('Preprint, arXiv:1810.048051.').arxiv, undefined);
  assert.equal(citationFacts('Available at https://arxiv.org/abs/math.GT/0309136.').arxiv, 'math.GT/0309136');
  assert.equal(citationFacts('Submitted to arXiv as arXiv:submit/1234567.').arxiv, undefined);
});

// Captured from arXiv's HTML on 2026-11-28, the "Cited by" titles shortened:
// a DOI only in a "Document" link (2611.28409 [3]), the same wrapped in a
// second resolver link (2611.28409 [2]), an arXiv id only in a link
// (2611.33605 [20]), arXiv's own DOI written out (2611.28405 [2]), a
// conference paper with no identifier (2611.32590) and an author-year
// citation LaTeXML did not split (2611.25702). Synthetic: [90] to [94], a
// publisher URL beside an arXiv link, an old-style id with its subject class,
// a DOI link that kept the citation's period, an erratum's DOI beside the
// entry's own, and a dataset's DOI beside the paper's arXiv link.
const BIBLIOGRAPHY = `<li id="bib.bib4" class="ltx_bibitem ltx_bib_article"><span class="ltx_tag ltx_bib_key ltx_role_refnum ltx_tag_bibitem">[3]</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">N. S. Clayton and A. Dickinson</span><span class="ltx_text ltx_bib_year"> (1998)</span>
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">Episodic-like memory during cache recovery by scrub jays</span>.
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_journal">Nature</span> <span class="ltx_text ltx_bib_volume">395</span> (<span class="ltx_text ltx_bib_number">6699</span>), <span class="ltx_text ltx_bib_pages">pp.&#160;272–274</span>.
</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://dx.doi.org/10.1038/26216" title="" class="ltx_ref doi ltx_bib_external">Document</a></span>
</span>
<span class="ltx_bibblock ltx_bib_cited">Cited by: <a href="#S1.p1.1" title="1 Introduction" class="ltx_ref"><span class="ltx_text ltx_ref_tag">§1</span></a>.
</span></li>
<li id="bib.bib27" class="ltx_bibitem ltx_bib_article"><span class="ltx_tag ltx_bib_key ltx_role_refnum ltx_tag_bibitem">[2]</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">E. Tulving</span><span class="ltx_text ltx_bib_year"> (2002)</span>
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">Episodic memory: from mind to brain</span>.
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_journal">Annual Review of Psychology</span> <span class="ltx_text ltx_bib_volume">53</span> (<span class="ltx_text ltx_bib_number">Volume 53, 2002</span>), <span class="ltx_text ltx_bib_pages">pp.&#160;1–25</span>.
</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://dx.doi.org/https%3A//doi.org/10.1146/annurev.psych.53.100901.135114" title="" class="ltx_ref doi ltx_bib_external">Document</a></span>
</span>
<span class="ltx_bibblock ltx_bib_cited">Cited by: <a href="#S1.p1.1" title="1 Introduction" class="ltx_ref"><span class="ltx_text ltx_ref_tag">§1</span></a>.
</span></li>
<li id="bib.bib25" class="ltx_bibitem ltx_bib_inproceedings"><span class="ltx_tag ltx_bib_key ltx_role_refnum ltx_tag_bibitem">[20]</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">F. Perez and I. Ribeiro</span><span class="ltx_text ltx_bib_year"> (2022)</span>
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">Ignore previous prompt: attack techniques for language models</span>.
</span>
<span class="ltx_bibblock">In <span class="ltx_text ltx_bib_inbook">NeurIPS Workshop on Machine Learning Safety</span>,
</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://arxiv.org/abs/2211.09527" title="" class="ltx_ref ltx_bib_external">Link</a></span>
</span>
<span class="ltx_bibblock ltx_bib_cited">Cited by: <a href="#S6.p3.1" title="VI Related Work" class="ltx_ref"><span class="ltx_text ltx_ref_tag">§VI</span></a>.
</span></li>
<li id="bib.bib2" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[2]</span>
<span class="ltx_bibblock">
S&#160;Lee, D&#160;Shin, Y&#160;Lee, and S&#160;Kim.

</span>
<span class="ltx_bibblock">Can large language models develop gambling addiction?

</span>
<span class="ltx_bibblock"><em id="bib.bib2.1" class="ltx_emph ltx_font_italic">Advances in Neural Information Processing Systems (NeurIPS
2026)</em>, 2026.

</span>
<span class="ltx_bibblock">doi: <span class="ltx_ref ltx_nolink ltx_Url ltx_ref_self">10.48550/arXiv.2509.22818</span>.

</span></li>
<li id="bib.bib35" class="ltx_bibitem ltx_bib_inproceedings"><span class="ltx_tag ltx_bib_author-year ltx_role_refnum ltx_tag_bibitem">Bai <span class="ltx_text ltx_bib_etal">et al.</span> (2024)</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">Y. Bai, Y. Zhang, F. Feng, J. Lu, X. Zang, C. Lei, and Y. Song</span>
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">GradCraft: elevating multi-task recommendations through holistic gradient crafting</span>.
</span>
<span class="ltx_bibblock">In <span class="ltx_text ltx_bib_inbook">Proceedings of the 30th ACM SIGKDD Conference on Knowledge Discovery and Data Mining</span>,
</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_pages">pp.&#160;4774–4783</span>.
</span>
<span class="ltx_bibblock ltx_bib_cited">Cited by: <a href="#S1.p4.1" title="1. Introduction" class="ltx_ref"><span class="ltx_text ltx_ref_tag">§1</span></a>.
</span></li>
<li id="bib.bib90" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[90]</span>
<span class="ltx_bibblock">S. Weinberg.</span>
<span class="ltx_bibblock">A paper with a publisher page and an arXiv copy.</span>
<span class="ltx_bibblock">Nucl. Phys. B 125, 1977. https://www.sciencedirect.com/science/article/abs/pii/0550321377903844.</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://arxiv.org/abs/2211.09527v2" class="ltx_ref ltx_bib_external">Link</a></span></span></li>
<li id="bib.bib91" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[91]</span>
<span class="ltx_bibblock">Z. Yun.</span>
<span class="ltx_bibblock">Regular points in affine Springer fibers.</span>
<span class="ltx_bibblock">Preprint, 2003, arXiv:math.GT/0309136.</span></li>
<li id="bib.bib92" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem">[92]</span>
<span class="ltx_bibblock">Y. Fukuda et al.</span>
<span class="ltx_bibblock">Evidence for oscillation of atmospheric neutrinos.</span>
<span class="ltx_bibblock">Phys. Rev. Lett. 81, 1998.</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://dx.doi.org/10.1103/PhysRevLett.81.1562." class="ltx_ref doi ltx_bib_external">Document</a></span></span></li>
<li id="bib.bib93" class="ltx_bibitem ltx_bib_article"><span class="ltx_tag ltx_bib_key ltx_role_refnum ltx_tag_bibitem">[93]</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">A. Author</span><span class="ltx_text ltx_bib_year"> (2020)</span></span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">A paper with an erratum</span>.</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_journal">Phys. Rev. D</span> <span class="ltx_text ltx_bib_volume">101</span>. Note: Erratum doi:10.1103/PhysRevD.102.039901, <a href="https://doi.org/10.1103/PhysRevD.102.039901" class="ltx_ref ltx_url">Erratum</a>.</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://dx.doi.org/10.1103/PhysRevD.101.012345" title="" class="ltx_ref doi ltx_bib_external">Document</a></span></span></li>
<li id="bib.bib94" class="ltx_bibitem ltx_bib_misc"><span class="ltx_tag ltx_bib_key ltx_role_refnum ltx_tag_bibitem">[94]</span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_author">B. Author</span><span class="ltx_text ltx_bib_year"> (2024)</span></span>
<span class="ltx_bibblock"><span class="ltx_text ltx_bib_title">A model and its released weights</span>.</span>
<span class="ltx_bibblock">External Links: <span class="ltx_text ltx_bib_links"><a href="https://doi.org/10.5281/zenodo.1234567" class="ltx_ref ltx_bib_external">Link</a>, <a href="https://arxiv.org/abs/2401.01234" class="ltx_ref ltx_bib_external">2401.01234</a></span></span></li>
<li id="bib.bib1" class="ltx_bibitem"><span class="ltx_tag ltx_role_refnum ltx_tag_bibitem"><span id="bib.bib1.4" class="ltx_text" style="font-size:90%;">Abadie (2005)</span></span>
<span class="ltx_bibblock"><span id="bib.bib1.6" class="ltx_text" style="font-size:90%;">
Abadie, A. (2005): “Semiparametric Difference-in-Differences
Estimators,” </span><em id="bib.bib1.7" class="ltx_emph ltx_font_italic" style="font-size:90%;">Review of Economic Studies</em><span id="bib.bib1.8" class="ltx_text" style="font-size:90%;">, 72, 1–19.
</span>
</span></li>`;

test('a reference opens by the identifiers its links name, and otherwise leads to its title in search', () => {
  const html = `<html><body><article class="ltx_document"><section class="ltx_bibliography"><h2 class="ltx_title ltx_title_bibliography">References</h2><ul class="ltx_biblist">${BIBLIOGRAPHY}</ul></section></article></body></html>`;
  const doc = parseArxivHtml(html, 'https://arxiv.org/html/2611.28409', source => parseHTML(source).document);
  assert.ok(doc);
  const byId = Object.fromEntries(doc.references.map(reference => [reference.id, reference]));
  const ids = (id: string) => ({ doi: byId[id]?.doi, arxiv: byId[id]?.arxiv });
  assert.deepEqual(ids('bib.bib4'), { doi: '10.1038/26216', arxiv: undefined });
  assert.deepEqual(ids('bib.bib27'), { doi: '10.1146/annurev.psych.53.100901.135114', arxiv: undefined });
  assert.deepEqual(ids('bib.bib25'), { doi: undefined, arxiv: '2211.09527' });
  assert.deepEqual(ids('bib.bib2'), { doi: undefined, arxiv: '2509.22818' });
  assert.deepEqual(ids('bib.bib35'), { doi: undefined, arxiv: undefined });
  assert.deepEqual(ids('bib.bib1'), { doi: undefined, arxiv: undefined });
  assert.deepEqual(ids('bib.bib90'), { doi: undefined, arxiv: '2211.09527' });
  assert.deepEqual(ids('bib.bib91'), { doi: undefined, arxiv: 'math/0309136' });
  assert.deepEqual(ids('bib.bib92'), { doi: '10.1103/PhysRevLett.81.1562', arxiv: undefined });
  assert.deepEqual(ids('bib.bib93'), { doi: '10.1103/PhysRevD.101.012345', arxiv: undefined });
  assert.deepEqual(ids('bib.bib94'), { doi: undefined, arxiv: '2401.01234' });
  assert.equal(byId['bib.bib4'].url, 'https://dx.doi.org/10.1038/26216');
  assert.equal(referenceSearchTitle(byId['bib.bib35']), 'GradCraft: elevating multi-task recommendations through holistic gradient crafting');
  assert.equal(byId['bib.bib1'].title, undefined);
  assert.equal(referenceSearchTitle(byId['bib.bib1']), 'Semiparametric Difference-in-Differences Estimators');
  const line = (text: string) => referenceSearchTitle({ id: 'x', label: '9', authors: [], text });
  assert.equal(line('Personal communication, 2019.'), '');
  assert.equal(line('A. Author, The so-called "dark matter" problem, Nature 2001.'), '');
  assert.equal(line('S Lee (2026): “Can large language models develop gambling addiction?” NeurIPS.'), 'Can large language models develop gambling addiction?');
});

// Synthetic JATS in Europe PMC's shapes: an arXiv id in a citation line, arXiv's
// own DOI as the pub-id, and a publisher URL that is no arXiv id.
test('a JATS reference keeps an arXiv id from its text and opens arXiv\'s DOI as arXiv', () => {
  const xml = `<article xmlns:xlink="http://www.w3.org/1999/xlink"><body><p>Text.</p></body><back><ref-list>
<ref id="R1"><label>1</label><mixed-citation publication-type="journal">Wei J, et al. Chain-of-thought prompting elicits reasoning in large language models. arXiv:2201.11903. 2022.</mixed-citation></ref>
<ref id="R2"><label>2</label><element-citation publication-type="preprint"><person-group person-group-type="author"><name><surname>Lee</surname><given-names>S</given-names></name></person-group><article-title>Can large language models develop gambling addiction?</article-title><year>2026</year><pub-id pub-id-type="doi">10.48550/arXiv.2509.22818</pub-id></element-citation></ref>
<ref id="R3"><label>3</label><mixed-citation publication-type="journal">Weinberg S. Nucl Phys B. 1977. <ext-link ext-link-type="uri" xlink:href="https://www.sciencedirect.com/science/article/abs/pii/0550321377903844">https://www.sciencedirect.com/science/article/abs/pii/0550321377903844</ext-link></mixed-citation></ref>
</ref-list></back></article>`;
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, writable: true, value: DOMParser });
  try {
    const doc = parseJats(xml, 'https://europepmc.org/article/PMC/PMC0000000', 'PMC0000000');
    assert.ok(doc);
    assert.deepEqual(doc.references.map(reference => ({ id: reference.id, doi: reference.doi, arxiv: reference.arxiv })), [
      { id: 'R1', doi: undefined, arxiv: '2201.11903' },
      { id: 'R2', doi: undefined, arxiv: '2509.22818' },
      { id: 'R3', doi: undefined, arxiv: undefined },
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  }
});

function arxiv(article: string) {
  const doc = parseArxivHtml(
    `<html lang="en"><body><article class="ltx_document">${article}</article></body></html>`,
    'https://arxiv.org/html/2611.23053v1',
    source => parseHTML(source).document,
  );
  assert.ok(doc);
  return doc;
}
const read = (doc: FullText) => doc.body.map(block => `${block.t}: ${blockInlines(block).map(plainText).join(' ').trim()}`);
const paragraphs = (count: number) => Array.from({ length: count }, (_, index) => `<div class="ltx_para"><p class="ltx_p">Paragraph ${index + 2}.</p></div>`).join('');
const INTRODUCTION = `<section id="S1" class="ltx_section">
<h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Introduction</h2>
<div id="S1.p1" class="ltx_para"><p id="S1.p1.1" class="ltx_p">Training large language models relies on many replicas.</p></div>
${paragraphs(8)}</section>`;

// Synthetic source headers: only explicitly marked affiliations identify a place.
test('arXiv retains structured title-page affiliations as plain text before omitting the header', () => {
  const doc = arxiv(`<div class="ltx_authors">
    <span class="ltx_personname">Alice Example</span>
    <span class="ltx_contact ltx_role_affiliation"><sup>1</sup>Université de <em>Montréal</em><br>Canada
      <a href="mailto:alice@example.org">alice@example.org</a><script>alert('unsafe')</script>
      <span class="ltx_note">Correspondence: Alice Example</span></span>
    <span class="ltx_contact ltx_role_affiliation">Université de Montréal, Canada</span>
    <span class="ltx_contact ltx_role_address">Department of Physics, Example Institute</span>
    <span class="ltx_contact ltx_role_email">alice@example.org</span>
    <span class="ltx_contact ltx_role_affiliation">Equal contribution</span>
    <span class="ltx_contact ltx_role_affiliation">Corresponding author: Alice Example</span>
  </div>
  <p class="ltx_p"><span class="ltx_contact ltx_role_affiliation">CNRS &amp; Institute &lt;script&gt;</span></p>
  ${INTRODUCTION}
  <div class="ltx_bibliography"><span class="ltx_role_affiliation">Reference University</span></div>`);
  assert.deepEqual(doc.affiliations, ['Université de Montréal, Canada', 'Department of Physics, Example Institute', 'CNRS & Institute <script>']);
  assert.equal(read(doc).some(block => block.includes('Montréal') || block.includes('CNRS')), false);
  assert.equal(bodyPassage(doc, 0), 'b1');
});

test('arXiv does not infer affiliations from loose title-page text, body or references', () => {
  const doc = arxiv(`<div class="ltx_authors"><span class="ltx_personname">Alice Example</span>
    <span class="ltx_role_email">alice@university.example</span></div>
    <p class="ltx_p">A study about University of Example.</p><p class="ltx_p">Equal contribution.</p>
    ${INTRODUCTION}
    <section><p class="ltx_p"><span class="ltx_role_affiliation">Body University</span></p></section>
    <div class="ltx_bibliography"><span class="ltx_role_affiliation">Reference University</span></div>`);
  assert.equal(doc.affiliations, undefined);
});

// Captured author blocks from the arXiv HTML of the id beside each, trimmed to
// one author's name and the contacts each test needs.
const creator = (name: string, ...contacts: string[]) => `<span class="ltx_creator ltx_role_author">
<span class="ltx_personname">${name}
</span><span class="ltx_author_notes"><span class="ltx_author_notes_content">
${contacts.join('\n')}</span></span></span>`;
const contact = (content: string, role = 'affiliation') =>
  `<span class="ltx_contact ltx_role_${role}"><span class="ltx_contact_name">${role === 'address' ? 'Address' : 'Affiliation'}:&#160;</span>${content}\n</span>`;
const affiliationsOf = (...creators: string[]) => arxiv(`<div class="ltx_authors">${creators.join('')}</div>${INTRODUCTION}`).affiliations;

test('arXiv keeps ordinary affiliations as the source prints them', () => {
  // 2611.29962
  assert.deepEqual(affiliationsOf(creator('Chenghan Li',
    contact('Division of Chemistry and Chemical Engineering, California Institute of Technology, Pasadena, CA 91125, USA'),
    contact('Marcus Center for Theoretical Chemistry, California Institute of Technology, Pasadena, CA 91125, USA'))), [
    'Division of Chemistry and Chemical Engineering, California Institute of Technology, Pasadena, CA 91125, USA',
    'Marcus Center for Theoretical Chemistry, California Institute of Technology, Pasadena, CA 91125, USA',
  ]);
});

test('an unfinished arXiv affiliation line continues into the same author\'s next one, and finished lines stay apart', () => {
  assert.deepEqual(affiliationsOf(
    // 2611.07214
    creator('Mohammad Salahshour',
      contact('<span class="ltx_text">Department of Collective Behaviour, Max Planck Institute of Animal Behavior,</span>'),
      contact('<span class="ltx_text">Konstanz, Germany</span>')),
    // 2612.03229
    creator('Yunsu Kim', contact('Department of'), contact('Artificial Intelligence'), contact('Sungkyunkwan University')),
    // 2612.00996: these lines are separate elements, the same markup as separate affiliations.
    creator('Panos Parpas', contact('Department of Computing'), contact('Imperial College London'), contact('London, UK')),
  ), [
    'Department of Collective Behaviour, Max Planck Institute of Animal Behavior, Konstanz, Germany',
    'Department of Artificial Intelligence',
    'Sungkyunkwan University',
    'Department of Computing',
    'Imperial College London',
    'London, UK',
  ]);
});

test('arXiv joins the lines of one affiliation with commas and splits affiliations at their footnote marks', () => {
  assert.deepEqual(affiliationsOf(
    // 2612.01580
    creator('Johann Usovitsch', contact('Institut für Physik, Humboldt-Universität zu Berlin,\n<br class="ltx_break">10099 Berlin, Germany')),
    // 2612.01774
    creator('Zixuan Su', contact('<sup class="ltx_sup"><span class="ltx_text ltx_font_italic">1</span></sup>Key Laboratory for Microstructural Material Physics of Hebei Province, School of Science, Yanshan University, Qinhuangdao, 066004, China\n<br class="ltx_break"><sup class="ltx_sup"><span class="ltx_text ltx_font_italic">2</span></sup>The Research Center for Theoretical Physics, Science School, Qingdao University of Technology, Qingdao 266033, China')),
    // 2612.03224
    creator('Simon Shaolei Du', contact('Department of Biostatistics, University of Washington<sup class="ltx_sup"><span class="ltx_text">†</span></sup><span class="ltx_text">Corresponding authors</span>')),
    // 2612.05023
    creator('Yeonwoo Seo', contact('\nKAIST AI\n<br class="ltx_break">{yeonwoo, jeongsol, yoojin.oh, jong.ye}@kaist.ac.kr\n<br class="ltx_break"><sup class="ltx_sup"><span class="ltx_text ltx_font_italic">∗</span></sup>Equal contribution')),
  ), [
    'Institut für Physik, Humboldt-Universität zu Berlin, 10099 Berlin, Germany',
    'Key Laboratory for Microstructural Material Physics of Hebei Province, School of Science, Yanshan University, Qinhuangdao, 066004, China',
    'The Research Center for Theoretical Physics, Science School, Qingdao University of Technology, Qingdao 266033, China',
    'Department of Biostatistics, University of Washington',
    'KAIST AI',
  ]);
});

test('a footnote mark after a word of an affiliation is a note on it, not the start of another', () => {
  // Synthetic: the mark sits between a name and the rest of its line, as a correspondence note does.
  assert.deepEqual(affiliationsOf(
    creator('Ada Example', contact('Department of Physics, Northbridge University<sup class="ltx_sup"><span class="ltx_text ltx_font_italic">†</span></sup>, Springfield 12345, Freedonia')),
    // Followed by a space, the mark numbers the affiliation that starts there.
    creator('Grace Example', contact('<sup class="ltx_sup">1</sup>Alpha University, Westfield, Freedonia<sup class="ltx_sup">2</sup> Beta Institute, Eastfield, Sylvania')),
  ), [
    'Department of Physics, Northbridge University, Springfield 12345, Freedonia',
    'Alpha University, Westfield, Freedonia',
    'Beta Institute, Eastfield, Sylvania',
  ]);
});

test('arXiv strips markup left in an affiliation and keeps its words in order', () => {
  assert.deepEqual(affiliationsOf(
    // 2611.36949 (elsarticle keys, no contact name in the source)
    `<span class="ltx_creator ltx_role_author"><span class="ltx_personname">Shaohua Gao</span><span class="ltx_author_notes"><span class="ltx_author_notes_content">
<span class="ltx_contact ltx_role_affiliation">organization=National Engineering Research Center of Robot Visual Perception and Control Technology,
addressline=Hunan University,
city=Changsha,
postcode=410082,
country=China
</span></span></span></span>`,
    // 2611.37947
    creator('\\name', contact('<span class="ltx_ERROR undefined">\\addr</span>Yale University')),
    // 2611.36332
    creator('Yvan Klaver', contact('Current address: Department of Microtechnology and Nanoscience (MC2), Chalmers University of Technology, Göteborg, Sweden')),
    // 2612.01239
    creator('Lorenzo Giaretto'),
    creator('Nicola Soave', contact('Lorenzo Giaretto and Nicola Soave \n<br class="ltx_break">Dipartimento di Matematica “Giuseppe Peano”, Università di Torino, \n<br class="ltx_break">Via Carlo Alberto 10,\n10123 Torino, Italy', 'address')),
    // 2612.01309
    creator('Chao Li', contact('Chao Li:\nSchool of Mathematics and Statistics, Ningxia University, Yinchuan, Ningxia, 750021, China.', 'address')),
  ), [
    'National Engineering Research Center of Robot Visual Perception and Control Technology, Hunan University, Changsha, 410082, China',
    'Yale University',
    'Department of Microtechnology and Nanoscience (MC2), Chalmers University of Technology, Göteborg, Sweden',
    'Dipartimento di Matematica “Giuseppe Peano”, Università di Torino, Via Carlo Alberto 10, 10123 Torino, Italy',
    'School of Mathematics and Statistics, Ningxia University, Yinchuan, Ningxia, 750021, China.',
  ]);
});

test('arXiv drops affiliation entries that name no affiliation, and keeps an author\'s stated independence', () => {
  assert.deepEqual(affiliationsOf(
    // 2612.00171
    creator('B. A. Weaver', contact('The authors’ affiliations are listed in Appendix <a href="#A4" class="ltx_ref"><span class="ltx_text ltx_ref_tag">D</span></a>.')),
    // 2612.03804
    creator('Wenwu Lu', contact('Chen Peng,\nJie Ding,\nXuebo Zhang, <em class="ltx_emph ltx_font_italic">Senior Member, IEEE</em>,\nand Haiming Gao, <em class="ltx_emph ltx_font_italic">Member, IEEE</em>')),
    // 2612.03729
    creator('Xuelong Li', contact('['), contact('[')),
    // 2610.39843
    creator('My Thi Diem Phan', contact('Independent researcher')),
  ), ['Independent researcher']);
});

test('JATS retains only article-front affiliations, without labels, email or author notes', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, writable: true, value: DOMParser });
  try {
    const doc = parseJats(`<article xml:lang="fr"><front><journal-meta><aff>Journal University</aff></journal-meta>
      <article-meta><contrib-group><contrib contrib-type="author"><aff><label>1</label>
      <institution-wrap><institution-id institution-id-type="ROR">https://ror.org/04mhzgx49</institution-id>
      <institution>Université de Montréal</institution></institution-wrap><addr-line>Montréal</addr-line><country>Canada</country>
      <email>alice@example.org</email><ext-link ext-link-type="email">other@example.org</ext-link>
      <script>alert('unsafe')</script><fn>Equal contribution</fn></aff></contrib></contrib-group>
      <aff><institution>Université de Montréal</institution><addr-line>Montréal</addr-line><country>Canada</country></aff>
      <aff><label>2</label><institution>CNRS &amp; Institute &lt;script&gt;</institution></aff>
      <aff>Corresponding author: Alice Example</aff><aff>alice@example.org</aff>
      <author-notes><aff>Notes University</aff></author-notes></article-meta></front>
      <body><p>Body text.</p><aff>Body University</aff></body>
      <back><ref-list><ref><mixed-citation><aff>Reference University</aff></mixed-citation></ref></ref-list></back>
      </article>`, 'https://europepmc.org/article/PMC/PMC0000000', 'PMC0000000');
    assert.ok(doc);
    assert.deepEqual(doc.affiliations, ['Université de Montréal, Montréal, Canada', 'CNRS & Institute <script>']);
    assert.equal(doc.lang, 'fr');
    assert.deepEqual(read(doc), ['p: Body text.']);
    const absent = parseJats('<article><front><article-meta><author-notes>University of Example</author-notes></article-meta></front><body><p>Text.</p></body></article>',
      'https://europepmc.org/article/PMC/PMC0000000', 'PMC0000000');
    assert.equal(absent?.affiliations, undefined);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  }
});

test('JATS separates tagged affiliation fields with commas and leaves the source punctuation alone', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, writable: true, value: DOMParser });
  try {
    // Captured from Europe PMC: the aff elements of PMC10800000, PMC11200000 and PMC11100000.
    const doc = parseJats(`<article><front><article-meta>
      <aff>
<institution>College of Science and Engineering, James Cook University</institution>, <addr-line>Townsville, QLD</addr-line><addr-line>4811</addr-line>, <country country="AU">Australia</country></aff>
      <aff id="advs8061-aff-0002">
<label>
<sup>2</sup>
</label>
<institution>Euler Technology</institution>
<city>Beijing</city>
<postal-code>102206</postal-code>
<country country="CN">China</country>
</aff>
      <aff id="aff1"><label>†</label>Former
Chair for Food Chemistry, Faculty of Chemistry, <institution>Technical University of Munich</institution>, Lise-Meitner-Str. 34, D-85354 Freising, <country>Germany</country></aff>
      </article-meta></front><body><p>Text.</p></body></article>`, 'https://europepmc.org/article/PMC/PMC0000000', 'PMC0000000');
    assert.deepEqual(doc?.affiliations, [
      'College of Science and Engineering, James Cook University, Townsville, QLD, 4811, Australia',
      'Euler Technology, Beijing, 102206, China',
      'Former Chair for Food Chemistry, Faculty of Chemistry, Technical University of Munich, Lise-Meitner-Str. 34, D-85354 Freising, Germany',
    ]);
  } finally {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  }
});

test('a title page arXiv left as loose paragraphs is not read as the paper, and the body keeps its numbering', () => {
  const doc = arxiv(`<div id="p1" class="ltx_para ltx_noindent">
<p id="p1.1" class="ltx_p">marginparsep has been altered.
<br class="ltx_break">topmargin has been altered.
<br class="ltx_break"></p>
</div>
<div id="p2" class="ltx_para ltx_noindent">
<p id="p2.1" class="ltx_p"><span id="p2.1.1" class="ltx_text ltx_font_bold ltx_font_italic">The page layout violates the ICML style.</span></p>
</div>
<div id="p3" class="ltx_para ltx_noindent">
<p id="p3.1" class="ltx_p">Please do not change the page layout, or include packages like geometry,
savetrees, or fullpage, which change it for you.</p>
</div><span class="ltx_rule ltx_align_center" style="width:100%;height:2.0pt;--ltx-bg-color:black;display:inline-block;"> </span>
<div id="p5" class="ltx_para ltx_noindent ltx_align_center">
<p id="p5.1" class="ltx_p"><span id="p5.1.1" class="ltx_text ltx_font_smallcaps">SPICE: Sparse Parameter Gossip for LLM Pretraining</span></p>
</div><span class="ltx_rule ltx_align_center" style="width:100%;height:1.0pt;--ltx-bg-color:black;display:inline-block;"> </span>
<div id="p6" class="ltx_para">
<p id="p6.1" class="ltx_p ltx_align_center"><span id="p6.1.1" class="ltx_text ltx_font_bold">Pietro Cagnasso</span> <sup id="p6.1.2" class="ltx_sup">1 </sup>
<span id="p6.1.9" class="ltx_text ltx_font_bold">Eugene Belilovsky</span> <sup id="p6.1.10" class="ltx_sup">1 </sup></p>
</div><span id="footnotex1" class="ltx_note ltx_role_footnotetext"><sup class="ltx_note_mark">†</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">†</sup><span class="ltx_note_type">footnotetext: </span><sup id="footnotex1.1" class="ltx_sup">1</sup>Concordia University
<br class="ltx_break">Technical report.</span></span></span>
<div id="abstract1" class="ltx_abstract"><h6 class="ltx_title ltx_title_abstract">Abstract</h6>
<p id="abstract1.1" class="ltx_p">Pretraining language models across distributed resources requires communication-efficient methods.</p>
</div>
${INTRODUCTION}`);

  assert.deepEqual(read(doc).slice(0, 2), ['heading: Introduction', 'p: Training large language models relies on many replicas.']);
  assert.equal(doc.abstract.length, 1);
  // Five paragraphs were left out; a passage saved in the introduction's text was saved as b6.
  assert.equal(bodyPassage(doc, 1), 'b6');
});

test('what is loose before the introduction is the title page; a figure there stays, under its saved name', () => {
  const note = (id: string, text: string) => `<span id="${id}" class="ltx_note ltx_role_footnote"><sup class="ltx_note_mark">1</sup><span class="ltx_note_outer"><span class="ltx_note_content"><sup class="ltx_note_mark">1</sup>${text}</span></span></span>`;
  const doc = arxiv(`<div class="ltx_para"><p class="ltx_p">A. Author${note('footnote1', 'Supported by a grant.')}</p></div>
<figure id="S0.F1" class="ltx_figure"><img src="x1.png" alt="A robot" width="598" height="200">
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>The method at a glance.</figcaption></figure>
<div class="ltx_abstract"><p class="ltx_p">We study robots.</p></div>
<div class="ltx_para"><p class="ltx_p"> </p></div>
<div class="ltx_para"><p class="ltx_p">A Preprint</p></div>
<figure class="ltx_float"><div class="ltx_para"><p class="ltx_p">Box 1: what a robot is.</p></div></figure>
<ul class="ltx_itemize"><li class="ltx_item"><div class="ltx_para"><p class="ltx_p"><span class="ltx_text ltx_font_bold">Keywords:</span> robots, control</p></div></li></ul>
<nav class="ltx_TOC ltx_list_toc ltx_toc_toc"><h6 class="ltx_title ltx_title_contents">Contents</h6>
<ol class="ltx_toclist"><li class="ltx_tocentry"><a href="#S1" class="ltx_ref"><span class="ltx_text ltx_ref_title">1 Introduction</span></a></li></ol></nav>
${INTRODUCTION.replace('many replicas.', `many replicas.${note('footnote2', 'Nearly.')}`)}`);

  assert.deepEqual(read(doc).slice(0, 4), [
    'figure: The method at a glance.',
    'p: Box 1: what a robot is.',
    'heading: Introduction',
    'p: Training large language models relies on many replicas.1',
  ]);
  assert.deepEqual(doc.notes.map(item => item.id), ['footnote2']);
  // The source held author, figure, "A Preprint", box, keywords, "Contents", then the introduction.
  assert.deepEqual([0, 1, 2, 3].map(index => bodyPassage(doc, index)), ['b1', 'b3', 'b6', 'b7']);
});

test('where no introduction opens the paper, only what precedes a marked abstract is left out', () => {
  const references = '<section class="ltx_bibliography"><h2 class="ltx_title ltx_title_bibliography">References</h2><ul class="ltx_biblist"><li id="bib.bib1" class="ltx_bibitem"><span class="ltx_bibblock">A. Author. A title.</span></li></ul></section>';
  const letter = arxiv(`<div class="ltx_para"><p class="ltx_p">A. Author, Somewhere University</p></div>
<div class="ltx_abstract"><p class="ltx_p">We measure neutrinos.</p></div>
<div class="ltx_para"><p class="ltx_p">Introduction.—How are neutrinos made?</p></div>
<div class="ltx_para"><p class="ltx_p">Their flavor has not been measured.</p></div>${references}`);
  assert.equal(letter.leftOut?.length, 1);
  assert.deepEqual(read(letter), ['p: Introduction.—How are neutrinos made?', 'p: Their flavor has not been measured.']);
  assert.equal(bodyPassage(letter, 0), 'b1');

  const results = `<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Results</h2>
<div class="ltx_para"><p class="ltx_p">We find it.</p></div></section>`;
  const unmarked = arxiv(`<div class="ltx_para"><p class="ltx_p">Neural networks have become powerful models.</p></div>${results}`);
  assert.deepEqual(read(unmarked), ['p: Neural networks have become powerful models.', 'heading: Results', 'p: We find it.']);
  assert.equal(bodyPassage(unmarked, 0), 'b0');

  const abstractInside = arxiv(`<div class="ltx_para"><p class="ltx_p">Neural networks have become powerful models.</p></div>
<section id="S1" class="ltx_section"><div class="ltx_abstract"><p class="ltx_p">We study them.</p></div>
<div class="ltx_para"><p class="ltx_p">They learn.</p></div><div class="ltx_para"><p class="ltx_p">They forget.</p></div>
<div class="ltx_para"><p class="ltx_p">They recall.</p></div></section>`);
  assert.equal(read(abstractInside)[0], 'p: Neural networks have become powerful models.');

  // An abstract that closes the paper has the text before it.
  const abstractLast = arxiv(`<div class="ltx_para"><p class="ltx_p">The note opens here.</p></div>
<div class="ltx_para"><p class="ltx_p">And ends here.</p></div>
<div class="ltx_abstract"><p class="ltx_p">A summary placed at the end.</p></div>
<section class="ltx_section"><h2 class="ltx_title ltx_title_section">Acknowledgements</h2>
<div class="ltx_para"><p class="ltx_p">We thank the referee.</p></div></section>${references}`);
  assert.deepEqual(read(abstractLast).slice(0, 2), ['p: The note opens here.', 'p: And ends here.']);
});

test('the introduction cut needs the introduction itself, and a title page shorter than the paper', () => {
  const supplement = arxiv(`<div class="ltx_abstract"><p class="ltx_p">We measure neutrinos.</p></div>
<div class="ltx_para"><p class="ltx_p">How are neutrinos made?</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">I </span>Introduction to the supplement</h2>
${paragraphs(8)}</section>`);
  assert.equal(read(supplement)[0], 'p: How are neutrinos made?');

  const algebra = arxiv(`<div class="ltx_para"><p class="ltx_p">Groups act on sets.</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Abstract algebra background</h2>${paragraphs(8)}</section>`);
  assert.equal(read(algebra)[0], 'p: Groups act on sets.');

  const longOpening = arxiv(`${paragraphs(3)}<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction</h2>${paragraphs(2)}</section>`);
  assert.equal(read(longOpening)[0], 'p: Paragraph 2.');

  // The opening of 2611.34715, shortened.
  const summary = arxiv(`<div class="ltx_para"><p class="ltx_p">YITP-26-169</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section"><span class="ltx_tag ltx_tag_section">1 </span>Introduction and summary</h2>${paragraphs(2)}</section>`);
  assert.equal(read(summary)[0], 'heading: Introduction and summary');

  const abstractSection = arxiv(`<div class="ltx_para"><p class="ltx_p">A. Author, Somewhere University</p></div>
<section id="S1" class="ltx_section"><h2 class="ltx_title ltx_title_section">Abstract</h2>${paragraphs(2)}</section>
<section id="S2" class="ltx_section"><h2 class="ltx_title ltx_title_section">Introduction and summary</h2>${paragraphs(2)}</section>`);
  assert.deepEqual(read(abstractSection).slice(0, 2), ['heading: Abstract', 'p: Paragraph 2.']);
  assert.equal(bodyPassage(abstractSection, 0), 'b1');
});

// Captured markup shapes from arXiv 2604.00965v1 and 2611.37168v1, with
// surrounding prose shortened. The unsafe assets and mixed panel are synthetic.
const VECTOR_FIGURE = `<figure id="S1.F1" class="ltx_figure"><object type="image/svg+xml" data="2604.00965v1/tokenize.svg" id="S1.F1.g1" class="ltx_graphics" width="476" height="174"></object>
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Example of character tokenization of at most two characters.</figcaption></figure>`;
const LOST_FOREST = `<figure id="S1.F2" class="ltx_figure"><div class="ltx_transformed_outer"><span class="ltx_transformed_inner"><span id="S1.F2.3.1" class="ltx_ERROR">{forest}</span></span></div>
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 2: </span>A Taxonomy of Representative Studies Across Seven Milestones.</figcaption></figure>`;
const figurePaper = (content: string) => `<html lang="en"><body><article class="ltx_document">${content}</article></body></html>`;
const vectorPaper = figurePaper(`<p class="ltx_p">A Preprint</p><section id="S1"><h2 class="ltx_title">Introduction</h2>${VECTOR_FIGURE}<p class="ltx_p">Modern Natural Language Processing uses tokens.</p><p class="ltx_p">Next paragraph.</p></section>`);

test('reads arXiv SVG objects without changing the saved identities of surrounding paragraphs', () => {
  const previous = Object.getOwnPropertyDescriptor(globalThis, 'DOMParser');
  Object.defineProperty(globalThis, 'DOMParser', { configurable: true, writable: true, value: DOMParser });
  let doc: FullText | null;
  try {
    doc = parseArxivHtml(vectorPaper, 'https://arxiv.org/html/2604.00965v1');
  } finally {
    if (previous) Object.defineProperty(globalThis, 'DOMParser', previous);
    else Reflect.deleteProperty(globalThis, 'DOMParser');
  }
  assert.ok(doc);
  assert.deepEqual(doc.body[1], {
    t: 'figure', id: 'S1.F1', label: 'Figure 1', passage: 'f0',
    images: [{ src: 'https://arxiv.org/html/2604.00965v1/tokenize.svg', alt: undefined, width: 476, height: 174 }],
    caption: [{ t: 'text', text: 'Example of character tokenization of at most two characters.' }],
  });
  assert.deepEqual(doc.body.map((_, index) => bodyPassage(doc, index)), ['b1', 'f0', 'b2', 'b3']);
  assert.deepEqual(doc.readingIssues, []);
  assert.equal(doc.conversionErrors, 0);
  const worker = parseArxivHtml(vectorPaper, 'https://arxiv.org/html/2604.00965v1', source => parseHTML(source).document);
  assert.deepEqual(worker, doc);
});

test('recovered figures before title-page omissions keep their own and later passages stable', () => {
  const doc = arxiv(`${VECTOR_FIGURE}<p class="ltx_p">Author metadata.</p><p class="ltx_p">A Preprint</p>${INTRODUCTION}`);
  assert.equal(bodyPassage(doc, 0), 'f0');
  assert.equal(bodyPassage(doc, 1), 'b2');
  assert.equal(bodyPassage(doc, 2), 'b3');
  assert.deepEqual(doc.leftOut, [0, 1]);
});

test('reports the missing forest figure once and excludes already omitted title-page errors', () => {
  const doc = arxiv(`<p id="p1.1" class="ltx_p"><span class="ltx_ERROR">\\contribution</span>Equal Contribution
<span class="ltx_ERROR">\\contribution</span>Corresponding Authors <span class="ltx_ERROR">\\checkdata</span>Email</p>
<section id="S1"><h2 class="ltx_title">Introduction</h2><p class="ltx_p">Text before the figure.</p>${LOST_FOREST}<p class="ltx_p">Text after the figure.</p></section>`);
  assert.equal(doc.conversionErrors, 4);
  assert.deepEqual(doc.readingIssues, [{ kind: 'figure', target: 'S1.F2', label: 'Figure 2' }]);
  const figure = doc.body.find(block => block.t === 'figure');
  assert.ok(figure?.t === 'figure');
  assert.equal(figure.id, 'S1.F2');
  assert.equal(plainText(figure.caption), 'A Taxonomy of Representative Studies Across Seven Milestones.');
  assert.deepEqual(figure.images, []);
  assert.deepEqual(doc.body.map((_, index) => bodyPassage(doc, index)), ['b1', 'b2', 'f0', 'b3']);
  assert.equal(planFullPaperTranslation(doc), null, 'the presentation change must not unlock a document translation');
});

test('keeps title, abstract, reference and body errors, deduplicating markers within a block', () => {
  const doc = arxiv(`<h1 id="title" class="ltx_title ltx_title_document">An <span class="ltx_ERROR">unread title</span></h1>
<div class="ltx_abstract"><p id="abstract" class="ltx_p">An <span class="ltx_ERROR">unread abstract</span></p></div>
<section id="S1"><h2 class="ltx_title">Introduction</h2><p id="body" class="ltx_p">An <span class="ltx_ERROR">unread <span class="ltx_ERROR">nested</span></span> sentence.</p></section>
<div class="ltx_bibliography"><ul><li id="bib1" class="ltx_bibitem"><span class="ltx_bibblock">A <span class="ltx_ERROR">reference</span></span></li></ul></div>`);
  assert.equal(doc.conversionErrors, 5);
  assert.deepEqual(doc.readingIssues, [
    { kind: 'conversion', target: 'title' }, { kind: 'conversion', target: 'abstract' },
    { kind: 'conversion', target: 'body' }, { kind: 'conversion', target: 'bib1' },
  ]);
});

test('preserves image and vector panel order, uses object fallbacks once, and flags rejected assets', () => {
  const doc = arxiv(`<section><figure id="mixed" class="ltx_figure">
<img src="first.png"><object type="image/svg+xml" data="second.svg"><img src="fallback.png"></object>
<object type="text/html" data="page.html"><img src="third.png"></object>
<img src="https://elsewhere.example/fourth.png"><svg><path d="M0 0"/></svg>
<figcaption><span class="ltx_tag">Figure 3: </span>Panels.</figcaption></figure><p class="ltx_p">Body.</p></section>`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.deepEqual(figure.images.map(image => image.src), [
    'https://arxiv.org/html/first.png', 'https://arxiv.org/html/second.svg', 'https://arxiv.org/html/third.png',
  ]);
  assert.equal(bodyPassage(doc, 0), 'b0', 'a pre-existing image figure keeps its passage');
  assert.equal(bodyPassage(doc, 1), 'b1');
  assert.deepEqual(doc.readingIssues, [{ kind: 'figure', target: 'mixed', label: 'Figure 3' }]);
});

test('missing or unsafe graphics retain captions and anchors without admitting another origin or executable markup', () => {
  for (const graphic of [
    '<object type="image/svg+xml" data="https://elsewhere.example/figure.svg"></object>',
    '<object type="image/svg+xml" data="javascript:alert(1)"></object>',
    '<object type="image/svg+xml" data="page.html"></object>',
    '<embed src="figure.svg">',
    '<img src="data:image/svg+xml,bad">',
  ]) {
    const doc = arxiv(`<figure class="ltx_figure">${graphic}<figcaption>A figure.</figcaption></figure>${INTRODUCTION}`);
    const figure = doc.body[0];
    assert.ok(figure.t === 'figure');
    assert.deepEqual(figure.images, []);
    assert.equal(plainText(figure.caption), 'A figure.');
    assert.ok(figure.id);
    assert.deepEqual(doc.readingIssues, [{ kind: 'figure', target: figure.id, label: undefined }]);
  }
});

// Captured shape of arXiv:2611.31629v1 Figure 1, cut to one label, one formula and one box; the
// link around the formula and the clip path are synthetic.
const PICTURE = `<svg id="F1.pic1" class="ltx_picture" height="226.45" overflow="visible" version="1.1" viewBox="0 0 610.94 226.45" width="610.94">
<defs><clippath id="clip"><rect x="0" y="0" width="60" height="40"/></clippath></defs>
<g style="--ltx-stroke-color:#000000;--ltx-fill-color:#000000;" fill="#000000" stroke="#000000" stroke-width="0.4pt" transform="translate(0,226.45) matrix(1 0 0 -1 0 0)">
<g transform="matrix(1.0 0.0 0.0 1.0 4.89 191.77)"><foreignobject style="--ltx-fo-width:10.81em;--ltx-fo-height:0.63em;font-size:9.9pt;" height="11.07" overflow="visible" transform="matrix(1 0 0 -1 0 8.65)" width="148.02">
<span class="ltx_foreignobject_container"><span class="ltx_foreignobject_content"><span id="F1.pic1.1" class="ltx_text ltx_font_sansserif ltx_font_bold other" style="font-size:90%;--ltx-fg-color:#2B5A94;position:fixed">A &amp; B <a href="https://elsewhere.example/x"><math alttext="x&lt;1"><mi mathvariant="normal" onclick="alert(1)">x</mi></math></a></span></span></span></foreignobject></g>
<g fill="#E2E9F1" stroke="#4C77AA" clip-path="url(#clip)"><path style="fill:none" d="M 55.67 142.72 L 27 142.72 Z" onclick="alert(1)"/></g></g></svg>`;
const pictureSource = (src: string) => decodeURIComponent(src.replace('data:image/svg+xml;charset=utf-8,', ''));

test('a picture arXiv draws in the page becomes one image rebuilt from allowed shapes, labels and MathML', () => {
  const doc = arxiv(`<section><figure id="F1" class="ltx_figure"><span class="ltx_inline-block">${PICTURE}</span>
<figcaption><span class="ltx_tag">Figure 1: </span>Fixed versus self-assembled routing.</figcaption></figure><p class="ltx_p">Body.</p></section>`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.deepEqual(doc.readingIssues, []);
  assert.deepEqual(figure.images.map(image => [image.width, image.height]), [[610.94, 226.45]]);
  assert.equal(bodyPassage(doc, 1), 'b0', 'the paragraph after it keeps its saved name');
  const source = pictureSource(figure.images[0].src);
  assert.ok(source.startsWith('<svg xmlns="http://www.w3.org/2000/svg" id="F1.pic1" class="ltx_picture" height="226.45" overflow="visible" viewBox="0 0 610.94 226.45" width="610.94"><style>'));
  assert.ok(source.includes('<clipPath id="clip"><rect x="0" y="0" width="60" height="40"></rect></clipPath>'));
  assert.ok(source.includes('<g fill="#E2E9F1" stroke="#4C77AA" clip-path="url(#clip)"><path style="fill:none" d="M 55.67 142.72 L 27 142.72 Z"></path></g>'));
  assert.ok(source.includes('<foreignObject style="font-size:9.9pt" height="11.07" overflow="visible" transform="matrix(1 0 0 -1 0 8.65)" width="148.02">'));
  assert.ok(source.includes('<span xmlns="http://www.w3.org/1999/xhtml" class="ltx_foreignobject_container">'));
  assert.ok(source.includes('<span class="ltx_text ltx_font_sansserif ltx_font_bold" style="font-size:90%;color:#2B5A94">A &amp; B '
    + '<math xmlns="http://www.w3.org/1998/Math/MathML" alttext="x&lt;1"><mi mathvariant="normal">x</mi></math></span>'));
  for (const left of ['elsewhere', 'onclick', 'position', '<a ', 'F1.pic1.1', '--ltx']) assert.equal(source.includes(left), false, left);
});

// Synthetic: LaTeXML sets a \\parbox label as a paragraph inside the picture.
test('a paragraph that labels a shown picture is read in the image only, and later passages keep their names', () => {
  const picture = (extra: string) => `<svg width="100" height="50"><path d="M 0 0 L 9 9"/>${extra}<foreignobject width="80" height="20">
<div class="ltx_minipage"><p class="ltx_p">A label inside the picture.</p></div></foreignobject></svg>`;
  const shown = arxiv(`<section><figure id="F1" class="ltx_figure">${picture('')}</figure><p class="ltx_p">Body.</p></section>`);
  assert.deepEqual(read(shown), ['figure: ', 'p: Body.']);
  assert.ok(shown.body[0].t === 'figure');
  assert.ok(pictureSource(shown.body[0].images[0].src).includes('<p class="ltx_p">A label inside the picture.</p>'));
  const refused = arxiv(`<section><figure id="F1" class="ltx_figure">${picture('<image href="a.png"/>')}</figure><p class="ltx_p">Body.</p></section>`);
  assert.deepEqual(read(refused), ['figure: ', 'p: A label inside the picture.', 'p: Body.']);
  assert.equal(bodyPassage(shown, 1), 'b1');
  assert.equal(bodyPassage(refused, 2), 'b1');
  const titled = arxiv(`<section><h6 class="ltx_title ltx_runin">Setup.</h6><figure id="F1" class="ltx_figure">${picture('')}</figure><p class="ltx_p">Body.</p></section>`);
  assert.deepEqual(read(titled), ['figure: ', 'p: Setup. Body.'], 'a run-in title opens its own paragraph, not the label');
  assert.equal(bodyPassage(titled, 1), 'b1');
});

// Synthetic: each picture holds one thing an image cannot show or a reader must not load.
test('a picture that cannot be shown whole is refused, and its figure stays reported', () => {
  const shape = '<path d="M 0 0 L 9 9"/>';
  for (const picture of [
    `<svg width="100" height="50">${shape}<script>alert(1)</script></svg>`,
    `<svg width="100" height="50">${shape}<image href="https://elsewhere.example/a.png" width="9" height="9"/></svg>`,
    `<svg width="100" height="50">${shape}<foreignobject width="9" height="9"><iframe src="https://elsewhere.example/"></iframe></foreignobject></svg>`,
    `<svg width="100" height="50">${shape}<foreignobject width="9" height="9"><span><style>span{color:red}</style>Label</span></foreignobject></svg>`,
    // LaTeXML's frame around a picture it could not convert (2612.02177v1 Figure 2).
    '<svg width="498.71" height="296" viewBox="0 0 498.71 296"><g transform="translate(0,296) scale(1,-1)"></g></svg>',
    // A positioning mark inside a listing (2612.03435v1 Algorithm 1), which draws outside its own box.
    `<svg width="1" height="1" overflow="visible" viewBox="0 0 1 1">${shape}</svg>`,
    `<svg width="100%" height="50">${shape}</svg>`,
    `<svg>${shape}</svg>`,
    `<svg width="100" height="50"><path d="M 0 0 ${'L 1 1 '.repeat(200_000)}"/></svg>`,
    // A shape drawn again by reference can be drawn any number of times.
    `<svg width="100" height="50"><g id="a">${shape}</g><use href="#a"/></svg>`,
    `<span class="ltx_transformed_inner" style="transform:scale(3,3);"><svg width="4000" height="2000">${shape}</svg></span>`,
    // The drawing inside a refused picture is not shown in its place.
    `<svg width="100" height="50">${shape}<image href="a.png" width="9" height="9"/><foreignobject width="50" height="25"><svg width="50" height="25">${shape}</svg></foreignobject></svg>`,
  ]) {
    const doc = arxiv(`<figure id="F1" class="ltx_figure">${picture}<figcaption><span class="ltx_tag">Figure 1: </span>A figure.</figcaption></figure>${INTRODUCTION}`);
    const figure = doc.body[0];
    assert.ok(figure.t === 'figure');
    assert.deepEqual(figure.images, [], picture);
    assert.deepEqual(doc.readingIssues, [{ kind: 'figure', target: 'F1', label: 'Figure 1' }], picture);
  }
});

test('a rebuilt picture keeps references inside itself and drops what points outside', () => {
  const doc = arxiv(`<figure id="F1" class="ltx_figure"><svg width="100" height="50"><defs><lineargradient id="shade"><stop offset="0" stop-color="#fff"/></lineargradient></defs>
<rect width="9" height="9" style="fill:url(#shade)"/><rect width="9" height="9" style="fill:url(https://elsewhere.example/a.svg#shade)"/>
<rect width="9" height="9" fill="url(https://elsewhere.example/b.svg#shade)" stroke="url(#shade)"/>
<rect width="8" height="8" fill="u\\72l(https://elsewhere.example/c.svg#shade)" clip-path="\\75rl(https://elsewhere.example/d.svg#clip)"/></svg></figure>${INTRODUCTION}`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  const source = pictureSource(figure.images[0].src);
  assert.ok(source.includes(' viewBox="0 0 100 50"'), 'a picture without a view box gets its own size as one');
  // Captured wrapper of arXiv:2611.31629v1 Figure 1: a picture drawn 610.94 wide and shown at the text width.
  const resized = arxiv(`<figure class="ltx_figure"><div class="ltx_inline-block ltx_transformed_outer" style="width:345.0pt;height:127.9pt;vertical-align:-0.0pt;">
<span class="ltx_transformed_inner" style="transform:translate(-48.3pt,17.9pt) scale(0.781383447572044,0.781383447572044) ;"><span class="ltx_inline-block">
<svg width="610.94" height="226.45"><path d="M 0 0 L 9 9"/></svg></span></span></div></figure>${INTRODUCTION}`).body[0];
  assert.ok(resized.t === 'figure');
  assert.deepEqual([resized.images[0].width, resized.images[0].height], [477.38, 176.94]);
  assert.ok(source.includes('<linearGradient id="shade"><stop offset="0" stop-color="#fff"></stop></linearGradient>'));
  assert.ok(source.includes('<rect width="9" height="9" style="fill:url(#shade)"></rect><rect width="9" height="9"></rect>'));
  assert.ok(source.includes('<rect width="9" height="9" stroke="url(#shade)"></rect>'));
  assert.ok(source.includes('<rect width="8" height="8"></rect>'), 'CSS escapes do not spell a reference past the check');
  assert.equal(source.includes('elsewhere'), false);
});

// Captured shape of arXiv:2612.05507v1 Figure 1 (\captionof in a minipage); the second paper is synthetic.
test('a figure that holds only its caption takes the picture from the paragraph before it', () => {
  const teaser = (block: string) => arxiv(`<div id="p7" class="ltx_para"><div id="p7.1" class="${block}">
<div id="p7.p1" class="ltx_para"><object type="image/svg+xml" data="2612.05507v1/representative_figure.svg" id="p7.g1" class="ltx_graphics" width="414" height="180"></object></div>
<figure id="S0.F1" class="ltx_figure ltx_align_center"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>VAI-1.3 achieves the strongest Vietnamese performance.</figcaption></figure>
</div></div>${INTRODUCTION}`);
  const doc = teaser('ltx_logical-block ltx_minipage ltx_align_middle');
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.deepEqual(figure.images, [{ src: 'https://arxiv.org/html/2612.05507v1/representative_figure.svg', alt: undefined, width: 414, height: 180 }]);
  assert.deepEqual(doc.readingIssues, []);
  assert.deepEqual(read(doc).slice(0, 2), ['figure: VAI-1.3 achieves the strongest Vietnamese performance.', 'heading: Introduction']);
  const apart = teaser('ltx_block');
  assert.ok(apart.body[0].t === 'figure');
  assert.deepEqual(apart.body[0].images, [], 'a picture in an unrelated paragraph is not adopted');
  assert.deepEqual(apart.readingIssues, [{ kind: 'figure', target: 'S0.F1', label: 'Figure 1' }]);
  // Captured shape of arXiv:2612.05956v1 Figure 1; the paragraph with an icon in its text is synthetic.
  const captionOnly = '<figure id="S0.F1" class="ltx_figure"><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Camera control.</figcaption></figure>';
  const photo = arxiv(`<div class="ltx_logical-block"><div id="p2" class="ltx_para"><img src="2612.05956v1/teaser_camera_8p.png" id="g1" class="ltx_graphics ltx_centering ltx_img_landscape" style="aspect-ratio:610/262;" width="610" height="262" alt="[Uncaptioned image]"> </div>
${captionOnly}</div>${INTRODUCTION}`).body[0];
  assert.ok(photo.t === 'figure');
  assert.deepEqual(photo.images, [{ src: 'https://arxiv.org/html/2612.05956v1/teaser_camera_8p.png', alt: undefined, width: 610, height: 262 }]);
  const icon = arxiv(`<div class="ltx_logical-block"><div class="ltx_para"><p class="ltx_p">Press <img src="icon.png" width="12" height="12"> to start.</p></div>${captionOnly}</div>${INTRODUCTION}`);
  const orphan = icon.body.find(block => block.t === 'figure');
  assert.ok(orphan?.t === 'figure');
  assert.deepEqual(orphan.images, [], 'a picture inside a line of text stays with the text');
  assert.deepEqual(icon.readingIssues, [{ kind: 'figure', target: 'S0.F1', label: 'Figure 1' }]);
  const inside = arxiv(`<figure id="F0" class="ltx_figure"><div class="ltx_logical-block"><div class="ltx_para"><object type="image/svg+xml" data="a.svg"></object></div>${captionOnly}</div></figure>${INTRODUCTION}`);
  assert.deepEqual(inside.body.slice(0, 2).map(block => block.t === 'figure' && block.images.length), [1, 0], 'a picture its own figure shows is not shown again');
});

// Captured shape of arXiv:2612.04744v1 Figure 1, with the pictures' label overlays left out.
test('panels of a figure are shown once, each under its own caption and anchor', () => {
  const panel = (id: string, tag: string, file: string) => `<div class="ltx_flex_cell ltx_flex_size_2"><figure id="${id}" class="ltx_figure ltx_figure_panel ltx_align_center">
<object type="image/svg+xml" data="2612.04744v1/${file}.svg" class="ltx_graphics" width="476" height="297"></object>
<figcaption class="ltx_caption ltx_centering"><span class="ltx_tag ltx_tag_figure"><span class="ltx_text">(${tag})</span> </span><span class="ltx_text">The ${file} panel.</span></figcaption></figure></div>`;
  const doc = arxiv(`<section><figure id="S3.F1" class="ltx_figure"><div class="ltx_flex_figure">${panel('S3.F1.sf1', 'a', 'transmission1')}${panel('S3.F1.sf2', 'b', 'transmission2')}</div>
<figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>The transmission coefficient.</figcaption></figure><p class="ltx_p">Body.</p></section>`);
  assert.deepEqual(doc.body.map(block => block.t), ['figure', 'p']);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.deepEqual(figure.images.map(image => [image.src.split('/').at(-1), image.id, image.label, plainText(image.caption ?? [])]), [
    ['transmission1.svg', 'S3.F1.sf1', '(a)', 'The transmission1 panel.'], ['transmission2.svg', 'S3.F1.sf2', '(b)', 'The transmission2 panel.'],
  ]);
  assert.deepEqual(doc.readingIssues, []);
  assert.equal(bodyPassage(doc, 1), 'b0');
  assert.deepEqual(figure.images.map(image => image.passage), ['f1', 'f2'], 'each caption keeps the passage it had as a figure of its own');
  // Synthetic: a group of panels with a caption of its own, between the figure and its panels.
  const grouped = arxiv(`<section><figure id="F1" class="ltx_figure"><figure id="F1.g1" class="ltx_figure ltx_figure_panel">${panel('F1.g1.a', 'a', 'left')}${panel('F1.g1.b', 'b', 'right')}
<figcaption class="ltx_caption">The upper row.</figcaption></figure><figcaption class="ltx_caption"><span class="ltx_tag ltx_tag_figure">Figure 1: </span>Two rows.</figcaption></figure></section>`);
  assert.deepEqual(read(grouped), ['figure: The left panel. The right panel. Two rows.', 'figure: The upper row.']);
  assert.deepEqual(grouped.body.map(block => block.t === 'figure' && block.id), ['F1', 'F1.g1']);
});

test('a caption is searched in the PDF with each formula marked as a gap', () => {
  const doc = arxiv(`<figure id="F1" class="ltx_figure"><img src="a.png"><figcaption><span class="ltx_tag">Figure 1: </span>The arc <math alttext="x^2+y^2=1"><mi>x</mi></math> (solid) and <em>its <math><mi>y</mi></math> chord</em>.</figcaption></figure>${INTRODUCTION}`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.equal(plainText(figure.caption), 'The arc  (solid) and its  chord.');
  assert.equal(captionSearchText(figure.caption), 'The arc \uFFFC (solid) and its \uFFFC chord.');
});

test('text-only float boxes stay prose and conversion markers in their content remain visible issues', () => {
  const doc = arxiv(`<figure class="ltx_float"><p class="ltx_p">Box 1: read this text.</p></figure>
<figure class="ltx_figure"><p id="box" class="ltx_p">Box 2: an <span class="ltx_ERROR">unread command</span>.</p></figure>${INTRODUCTION}`);
  assert.equal(doc.body[0].t, 'p');
  assert.equal(doc.body[1].t, 'p');
  assert.deepEqual(doc.readingIssues, [{ kind: 'conversion', target: 'box' }]);
  assert.deepEqual(doc.body.slice(0, 3).map((_, index) => bodyPassage(doc, index)), ['b0', 'b1', 'b2']);
});

test('table link and caption icons do not become an extra missing figure', () => {
  const doc = arxiv(`<figure id="S11.T2" class="ltx_table"><p class="ltx_p"><span class="ltx_caption">Links: <svg><path d="M0 0"/></svg></span></p>
<p class="ltx_p"><span class="ltx_tabular">Study <a href="https://example.org/paper"><svg><path d="M0 0"/></svg></a></span></p></figure>`);
  assert.deepEqual(read(doc), ['p: Links:', 'p: Study']);
  assert.deepEqual(doc.readingIssues, []);
  assert.deepEqual(doc.body.map((_, index) => bodyPassage(doc, index)), ['b0', 'b1']);
});

// Captured arXiv site-header structure; the unrelated and conflicting links are synthetic.
const providerPdfLinks = (...hrefs: string[]) => `<div class="arxiv-html-site-chrome"><header class="ds-site-header"><div class="ds-site-header-tools">${hrefs.map(href => `<a href="${href}" title="Download PDF">Download PDF</a>`).join('')}</div></header></div>`;
const versionedSource = (header: string, url = 'https://arxiv.org/html/2604.00965', article = VECTOR_FIGURE) => parseArxivHtml(
  `<html><body>${header}<article class="ltx_document">${article}</article></body></html>`, url, source => parseHTML(source).document,
);

test('pins an unversioned arXiv document to the version in the provider download link without rebasing assets', () => {
  const doc = versionedSource(providerPdfLinks('/pdf/2604.00965v1'));
  assert.ok(doc);
  assert.equal(doc.sourceUrl, 'https://arxiv.org/html/2604.00965v1');
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.equal(figure.images[0].src, 'https://arxiv.org/html/2604.00965v1/tokenize.svg');
  const relative = versionedSource(providerPdfLinks('/pdf/2604.00965v1'), undefined,
    '<figure class="ltx_figure"><img src="diagram.png"></figure><p class="ltx_p"><a href="notes.html">Notes</a></p>');
  assert.ok(relative);
  assert.equal(relative.sourceUrl, 'https://arxiv.org/html/2604.00965v1');
  assert.ok(relative.body[0].t === 'figure');
  assert.equal(relative.body[0].images[0].src, 'https://arxiv.org/html/diagram.png');
  assert.ok(relative.body[1].t === 'p');
  assert.deepEqual(relative.body[1].children, [{ t: 'link', href: 'https://arxiv.org/html/notes.html', children: [{ t: 'text', text: 'Notes' }] }]);
  assert.equal(versionedSource(providerPdfLinks('/pdf/hep-th/9901001v3'), 'https://arxiv.org/html/hep-th/9901001')?.sourceUrl,
    'https://arxiv.org/html/hep-th/9901001v3');
});

test('retains explicit versions and refuses ambiguous, unrelated or unsafe provider PDF links', () => {
  const original = 'https://arxiv.org/html/2604.00965';
  for (const links of [
    [], ['/pdf/2604.00965'], ['/pdf/2604.00965v0'], ['/pdf/2604.00965v1.pdf'],
    ['/pdf/2604.00966v1'], ['/pdf/2604.00965v1', '/pdf/2604.00965v2'],
    ['https://elsewhere.example/pdf/2604.00965v1'], ['http://arxiv.org/pdf/2604.00965v1'],
    ['https://user@arxiv.org/pdf/2604.00965v1'], ['/pdf/2604.00965v1?download=1'], ['/pdf/2604.00965v1#page=1'],
    ['javascript:alert(1)'], ['/pdf/2604.00965v1', '/pdf/2604.00966v1'],
  ]) assert.equal(versionedSource(providerPdfLinks(...links))?.sourceUrl, original, links.join(', '));
  assert.equal(versionedSource(providerPdfLinks('/pdf/2604.00965v1', '/pdf/2604.00965v1'))?.sourceUrl, `${original}v1`);
  assert.equal(versionedSource(providerPdfLinks('/pdf/2604.00965v2'), `${original}v1`)?.sourceUrl, `${original}v1`);
  for (const url of ['https://ar5iv.labs.arxiv.org/html/2604.00965', 'https://elsewhere.example/html/2604.00965', 'http://arxiv.org/html/2604.00965', 'https://user@arxiv.org/html/2604.00965', `${original}?x=1`, `${original}#S1`]) {
    assert.equal(versionedSource(providerPdfLinks('/pdf/2604.00965v1'), url)?.sourceUrl, url);
  }
});

test('paper-authored and ordinary PDF links cannot select the source version', () => {
  const original = 'https://arxiv.org/html/2604.00965';
  const articleHeader = providerPdfLinks('/pdf/2604.00965v3');
  assert.equal(versionedSource('', original, articleHeader + VECTOR_FIGURE)?.sourceUrl, original);
  assert.equal(versionedSource('<a href="/pdf/2604.00965v2" title="Download PDF">PDF</a>')?.sourceUrl, original);
  assert.equal(versionedSource(providerPdfLinks('/pdf/2604.00965v1'), original, articleHeader + VECTOR_FIGURE)?.sourceUrl, `${original}v1`);
});

test('a composed document names its blocks from its own passages, and falls back to position where one is missing', () => {
  const paragraph = (text: string) => ({ t: 'p' as const, children: [{ t: 'text' as const, text }] });
  const positional: FullText = {
    source: 'editor', sourceUrl: 'papertok-editor://fedcba9876543210-build', abstract: [paragraph('Abstract')],
    body: ['Kept', 'Accepted', 'Kept too', 'Unnamed'].map(paragraph), references: [], notes: [], conversionErrors: 0,
  };
  const doc: FullText = { ...positional, passages: { abstract: ['a0'], body: ['b0', 'e:0123456789abcdef:b0', 'b2'] } };
  assert.equal(abstractPassage(doc, 0), 'a0');
  assert.equal(bodyPassage(doc, 0), 'b0');
  assert.equal(bodyPassage(doc, 1), 'e:0123456789abcdef:b0');
  assert.equal(bodyPassage(doc, 2), 'b2');
  assert.equal(bodyPassage(doc, 3), 'e:fedcba9876543210:b3', 'a malformed document still names every block');
  assert.deepEqual([abstractPassage(positional, 0), ...positional.body.map((_, index) => bodyPassage(positional, index))],
    ['e:fedcba9876543210:a0', 'e:fedcba9876543210:b0', 'e:fedcba9876543210:b1', 'e:fedcba9876543210:b2', 'e:fedcba9876543210:b3']);
});

test('a numbered equation whose rows share one number keeps that number on its first row', () => {
  const cell = (tex: string) => `<td class="ltx_td ltx_eqn_cell"><math alttext="${tex}" display="inline"><mi>x</mi></math></td>`;
  const doc = parseArxivHtml(figurePaper(`<section class="ltx_section" id="S1"><h2 class="ltx_title ltx_title_section">Costs</h2>
    <table id="S1.E3" class="ltx_equationgroup ltx_eqn_table"><tbody>
      <tr id="S1.E3X" class="ltx_equation ltx_eqn_row">${cell('a')}${cell('=b')}<td rowspan="2" class="ltx_eqn_cell ltx_eqn_eqno"><span class="ltx_tag ltx_tag_equationgroup ltx_align_right">(3)</span></td></tr>
      <tr id="S1.E3Xa" class="ltx_equation ltx_eqn_row">${cell('c')}${cell('=d')}</tr>
    </tbody></table></section>`), 'https://arxiv.org/html/2611.40785', source => parseHTML(source).document);
  assert.ok(doc);
  const equations = doc.body.filter(block => block.t === 'equation');
  assert.deepEqual(equations.map(block => [block.id, block.label]), [['S1.E3', '(3)'], [undefined, undefined]]);
});

test('LaTeXML keeps invisible spacing and one visible label inside the picture', () => {
  const doc = arxiv(`<figure class="ltx_figure"><svg width="300" height="100"><foreignObject width="80" height="25">
    <span class="ltx_phantom ltx_vphantom">A</span><span style="visibility:hidden;position:fixed">B</span>
    <span class="ltx_minipage" style="--ltx-box-width:8em">C</span>
    </foreignObject></svg></figure>${INTRODUCTION}`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  const xml = new DOMParser().parseFromString(pictureSource(figure.images[0].src), 'image/svg+xml');
  assert.deepEqual([...xml.querySelectorAll('span')].map(span => [span.textContent, span.getAttribute('style')]), [
    ['A', 'visibility:hidden'], ['B', 'visibility:hidden'], ['C', 'width:8em'],
  ]);
});

test('a circuit nested in a flowchart belongs to the layout even when the flowchart cannot be drawn', () => {
  const circuit = '<object type="image/svg+xml" data="2611.23053v1/circuit.svg" width="111" height="34"><img src="2611.23053v1/circuit.png"></object>';
  for (const extra of ['', '<script/>', '<math tex="x"><xmath>x</xmath></math>', '<img src="https://elsewhere.example/x.png" width="10" height="8">']) {
    const doc = arxiv(`<figure id="F2" class="ltx_figure"><svg width="325" height="436">
      <path d="M1 1L5 5"/><foreignObject width="125" height="70"><span>Prepare initial state${circuit}${extra}</span></foreignObject>
      </svg><figcaption><span class="ltx_tag">Figure 2:</span> The overall procedure.</figcaption></figure>${INTRODUCTION}`);
    const figure = doc.body[0];
    assert.ok(figure.t === 'figure');
    assert.equal(figure.images.length, extra ? 0 : 1, extra);
    assert.equal(doc.readingIssues?.length, extra ? 1 : 0, extra);
    if (extra) continue;
    const [image] = figure.images;
    assert.equal(image.width, 325);
    assert.deepEqual(image.insets, [{ src: 'https://arxiv.org/html/2611.23053v1/circuit.svg', width: 111, height: 34, fallback: 'https://arxiv.org/html/2611.23053v1/circuit.png' }]);
    const drawing = pictureSource(image.src);
    assert.ok(drawing.includes('Prepare initial state'));
    assert.doesNotMatch(drawing, /<object|<img|https:\/\/arxiv/);
  }
});

test('object alternatives stay with their image and cannot add a different origin', () => {
  const doc = arxiv(`<figure><object type="image/svg+xml" data="a.svg"><img src="a.png"></object>
    <object type="image/svg+xml" data="b.svg"><img src="//elsewhere.example/b.png"></object></figure>${INTRODUCTION}`);
  const figure = doc.body[0];
  assert.ok(figure.t === 'figure');
  assert.deepEqual(figure.images.map(image => image.fallback), ['https://arxiv.org/html/a.png', undefined]);
});

test('insets must match the version in the official download link even when the response URL omits it', () => {
  for (const version of ['v1', 'v2']) {
    const doc = versionedSource(providerPdfLinks('/pdf/2604.00965v2'), undefined,
      `<figure><svg width="200" height="120"><foreignObject width="80" height="40">
      <object type="image/svg+xml" width="60" height="30" data="2604.00965${version}/inset.svg"></object>
      </foreignObject></svg></figure>${INTRODUCTION}`);
    const figure = doc?.body[0];
    assert.ok(figure?.t === 'figure');
    assert.equal(figure.images.length, version === 'v2' ? 1 : 0);
  }
});

test('hidden SVG text and direct phantom MathML keep their spacing and do not count as a visible drawing', () => {
  const hidden = '<text visibility="hidden">A</text><foreignObject><math class="ltx_phantom"><mi>B</mi></math></foreignObject>';
  for (const visible of ['', '<text>A</text>']) {
    const doc = arxiv(`<figure><svg width="200" height="120">${hidden}${visible}</svg></figure>${INTRODUCTION}`);
    const figure = doc.body[0];
    assert.ok(figure.t === 'figure');
    if (!visible) assert.deepEqual(figure.images, []);
    else {
      const xml = new DOMParser().parseFromString(pictureSource(figure.images[0].src), 'image/svg+xml');
      assert.deepEqual([...xml.querySelectorAll('[style="visibility:hidden"]')].map(el => el.textContent), ['A', 'B']);
    }
  }
});
