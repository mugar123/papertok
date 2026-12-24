const focusable = 'a[href],button,input,select,textarea,[tabindex],[contenteditable="true"]';

// A retained reader can gain links and controls while its text finishes loading behind another page.
export function suspendTabStops(element: HTMLElement) {
  const saved = new Map<HTMLElement, string | null>();
  const suppress = (control: HTMLElement) => {
    if (!control.matches(focusable) || control.tabIndex < 0) return;
    saved.set(control, control.getAttribute('tabindex'));
    control.tabIndex = -1;
  };
  const suppressTree = (node: Element) => {
    if (node instanceof HTMLElement) suppress(node);
    node.querySelectorAll<HTMLElement>(focusable).forEach(suppress);
  };
  suppressTree(element);
  const observer = new MutationObserver(records => {
    for (const record of records) {
      if (record.type === 'attributes' && record.target instanceof HTMLElement) suppress(record.target);
      for (const node of record.addedNodes) if (node instanceof Element) suppressTree(node);
    }
  });
  observer.observe(element, { childList: true, subtree: true, attributes: true, attributeFilter: ['tabindex', 'href', 'contenteditable'] });
  return () => {
    observer.disconnect();
    for (const [control, previous] of saved) {
      if (previous === null) control.removeAttribute('tabindex');
      else control.setAttribute('tabindex', previous);
    }
  };
}
