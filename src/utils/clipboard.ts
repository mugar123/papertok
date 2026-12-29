/**
 * Copy text to the clipboard, with the `execCommand` path for the browsers
 * that still refuse the async API outside a narrow set of conditions.
 *
 * Lifted out of ListsPage so the public list page shares one definition
 * instead of growing a second, subtly different copy — the async API alone
 * silently does nothing on older Safari, which reads as "the button is
 * broken" rather than as a missing capability.
 *
 * Throws when the copy did not happen, so callers can tell success from
 * failure instead of showing "copied" over nothing.
 */
export async function copyText(value: string) {
  // Presence is not permission: `writeText` exists and still rejects with
  // NotAllowedError inside embedded browsers, in non-secure contexts, and when
  // the document lost transient activation. Falling through on rejection —
  // rather than only when the method is missing — is what makes the button work
  // there instead of reporting a failure the older path would have handled.
  if (globalThis.navigator?.clipboard?.writeText) {
    try {
      await globalThis.navigator.clipboard.writeText(value);
      return;
    } catch {
      // fall through to the execCommand path below
    }
  }
  if (typeof document === 'undefined') throw new Error('Clipboard access is unavailable.');
  const input = document.createElement('textarea');
  input.value = value;
  input.setAttribute('readonly', '');
  input.style.position = 'fixed';
  input.style.opacity = '0';
  const previous = document.activeElement;
  const container = previous?.closest('dialog[open], [role="dialog"], [role="alertdialog"]') ?? document.body;
  container.appendChild(input);
  try {
    input.select();
    if (!document.execCommand('copy')) throw new Error('Clipboard access is unavailable.');
  } finally {
    if (document.activeElement === input && previous instanceof HTMLElement && previous.isConnected) {
      previous.focus({ preventScroll: true });
    }
    input.remove();
  }
}

/**
 * Copy an image to the clipboard as PNG, the one image type every browser's
 * clipboard accepts. The image host must allow CORS. The write starts at once
 * with a pending blob, so Safari still counts it as part of the click.
 */
export async function copyImage(src: string) {
  if (!globalThis.ClipboardItem || !globalThis.navigator?.clipboard?.write) throw new Error('Image copy is unavailable.');
  const png = fetch(src)
    .then(response => (response.ok ? response.blob() : Promise.reject(new Error(`Image request failed: ${response.status}`))))
    .then(async (blob) => {
      if (blob.type === 'image/png') return blob;
      // WebKit can display SVG in an Image while createImageBitmap rejects it.
      const image = new Image();
      const canvas = document.createElement('canvas');
      const url = URL.createObjectURL(blob);
      try {
        image.src = url;
        await image.decode();
        const { naturalWidth: width, naturalHeight: height } = image;
        if (width <= 0 || height <= 0 || width > 8192 || height > 8192 || width * height > 16_777_216) {
          throw new Error('Image is too large to copy.');
        }
        canvas.width = width;
        canvas.height = height;
        const context = canvas.getContext('2d');
        if (!context) throw new Error('Image conversion is unavailable.');
        context.drawImage(image, 0, 0);
        return await new Promise<Blob>((resolve, reject) => canvas.toBlob(out => (out ? resolve(out) : reject(new Error('Image could not be converted.'))), 'image/png'));
      } finally {
        URL.revokeObjectURL(url);
        canvas.width = 0;
        canvas.height = 0;
      }
    });
  const writing = globalThis.navigator.clipboard.write([new ClipboardItem({ 'image/png': png })]);
  await Promise.all([writing, png]);
}
