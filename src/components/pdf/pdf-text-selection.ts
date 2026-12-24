// For the same PDF page, zoom changes PDF.js's inline positioning, not its text runs.
// Keep the actual nodes at both ends of a native selection: the passage menu checks
// their identity, and either end can be on a page that redraws independently.
function updatePositions(current: HTMLElement, rendered: HTMLElement) {
  const live = current.ownerDocument.createTreeWalker(current);
  const next = rendered.ownerDocument.createTreeWalker(rendered);
  for (;;) {
    const a = live.nextNode();
    const b = next.nextNode();
    if (!a || !b) return a === b;
    // A changed run, line break or marked-content group needs the fresh layer in full.
    if (a.nodeName !== b.nodeName || a.nodeValue !== b.nodeValue || a.childNodes.length !== b.childNodes.length) return false;
    if (a instanceof Element && b instanceof Element) {
      const style = b.getAttribute('style');
      if (a.getAttribute('style') === style) continue;
      if (style === null) a.removeAttribute('style');
      else a.setAttribute('style', style);
    }
  }
}

export function replacePdfText(current: HTMLElement, rendered: HTMLElement, preserveSelection: boolean) {
  const selection = preserveSelection && current.ownerDocument.getSelection();
  if (selection && !selection.isCollapsed &&
    (current.contains(selection.anchorNode) || current.contains(selection.focusNode)) &&
    updatePositions(current, rendered)) return;
  current.replaceChildren(...rendered.childNodes);
}
