export interface PassageEditorAnchor {
  contextElement: HTMLElement;
  getBoundingClientRect: () => DOMRect;
}

export function passageEditorAnchor(node: Node, box: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom'>): PassageEditorAnchor {
  const element = node instanceof HTMLElement ? node : node.parentElement!;
  const contextElement = element.closest<HTMLElement>('th, td, .ft-table-scroll, [data-passage], .rd-p') ?? element;
  const origin = contextElement.getBoundingClientRect();
  const x = box.left - origin.left;
  const y = box.top - origin.top;
  return {
    contextElement,
    getBoundingClientRect() {
      const view = contextElement.getBoundingClientRect();
      return new window.DOMRect(view.left + x, view.top + y, box.right - box.left, box.bottom - box.top);
    },
  };
}
