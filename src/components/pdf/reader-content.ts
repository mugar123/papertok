/** A staged revision shares the scroll viewport, but its passages belong to a different document. */
export function readerContent<T extends ParentNode>(root: T): T | HTMLElement {
  for (let child = root.firstElementChild; child; child = child.nextElementSibling) {
    if (child instanceof HTMLElement && child.hasAttribute('data-reader-current')) return child;
  }
  return root;
}

/** Find a character again when a summary adds or removes a highlight and splits its text runs. */
export function textPointAt(block: Element, offset: number) {
  const walker = document.createTreeWalker(block, window.NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const size = node.textContent!.length;
    if (offset <= size) return [node, offset] as const;
    offset -= size;
  }
  return null;
}
