/** cmdk keeps focus on its input while the arrow keys move the selected row. */
export function activeSearchRow(field: HTMLElement) {
  if (!(field instanceof HTMLInputElement) || !field.hasAttribute('data-result-menu') || field.selectionStart !== field.selectionEnd) return null;
  const list = field.getAttribute('aria-controls');
  return list ? field.ownerDocument.getElementById(list)?.querySelector<HTMLElement>('[role="row"][aria-selected="true"]') : null;
}

export function searchCommandMenuTarget(field: HTMLElement) {
  const row = activeSearchRow(field);
  return row?.hasAttribute('data-desktop-menu') ? row : null;
}
