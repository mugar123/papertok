import assert from 'node:assert/strict';
import test from 'node:test';
import { DOMParser } from 'linkedom';
import { parseHTML } from 'linkedom/worker';
import { citationFacts, jatsTex, latexmlTex, parseArxivHtml, parseJats, referenceSearchTitle } from './full-text.ts';

// Captured: the array alttext (1512.03385), the Attention formula and the
// "CoRR, abs/1409.0473, 2014." line (1706.03762), and the Tian citation
// (PMC10756882). Synthetic: the \mbox, \mboxed and \lx@sectionsign formulas,
// the blank and null inputs, the tex-math wrappers, the BERT line and the
// citation with no year.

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
