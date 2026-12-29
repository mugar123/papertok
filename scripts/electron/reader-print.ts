import { session, WebContentsView } from 'electron';

const target = 'tauri://reader-print/';
const policy = [
  "sandbox", "default-src 'none'", "style-src 'unsafe-inline'", 'img-src data:',
  "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
].join('; ');
const limit = 64 * 1024 * 1024;

function printSession() {
  const isolated = session.fromPartition('reader-print', { cache: false });
  isolated.setPermissionCheckHandler(() => false);
  isolated.setPermissionRequestHandler((_, __, reply) => reply(false));
  isolated.on('will-download', event => event.preventDefault());
  isolated.webRequest.onBeforeRequest(({ url, resourceType, method }, reply) => {
    reply({ cancel: url !== target || resourceType !== 'mainFrame' || method !== 'GET' });
  });
  return isolated;
}

// The paper has no script privileges. Only this fixed, isolated script can adjust
// unbreakable math to the measured column width and mark broken embedded images.
const fitToPage = `(() => {
  for (const image of Array.from(document.images)) {
    if (image.naturalWidth) continue;
    const message = document.createElement('i');
    message.lang = 'en';
    message.textContent = image.dataset.unavailable || 'Image unavailable';
    image.replaceWith(message);
  }
  const sizes = [];
  for (const box of document.querySelectorAll('.math')) {
    if (box.clientWidth && box.scrollWidth > box.clientWidth) {
      sizes.push([box, (box.clientWidth - 1) / box.scrollWidth]);
    }
  }
  for (const [box, scale] of sizes) box.style.zoom = scale;
})()`;

async function printDocument(isolated: Electron.Session, html: string, signal: AbortSignal) {
  const view = new WebContentsView({
    webPreferences: {
      session: isolated, offscreen: true, sandbox: true, contextIsolation: true, nodeIntegration: false,
      javascript: false, devTools: false, disableDialogs: true, focusOnNavigation: false,
      spellcheck: false, imageAnimationPolicy: 'noAnimation',
    },
  });
  const page = view.webContents;
  page.setWindowOpenHandler(() => ({ action: 'deny' }));
  page.on('will-frame-navigate', event => event.preventDefault());
  page.on('will-redirect', event => event.preventDefault());
  page.on('will-attach-webview', event => event.preventDefault());

  const stopped = Promise.withResolvers<never>();
  const cancel = () => stopped.reject(new Error('PaperTok stopped preparing the PDF.'));
  const timer = setTimeout(cancel, 30_000);
  signal.addEventListener('abort', cancel);
  page.once('render-process-gone', cancel);
  try {
    isolated.protocol.handle('tauri', request => request.url === target ? new Response(html, {
      headers: {
        'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy,
        'X-DNS-Prefetch-Control': 'off', 'Cache-Control': 'no-store',
      },
    }) : Response.error());
    await Promise.race([page.loadURL(target), stopped.promise]);
    await Promise.race([page.executeJavaScriptInIsolatedWorld(100, [{ code: fitToPage }]), stopped.promise]);
    const pdf = await Promise.race([page.printToPDF({
      pageSize: 'A4', preferCSSPageSize: true, printBackground: true,
      generateTaggedPDF: true, generateDocumentOutline: true,
    }), stopped.promise]);
    if (pdf.length > limit) throw new Error('The PDF is larger than 64 MB.');
    return pdf.toString('base64');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    // Keeping only webContents lets Electron collect the unattached view mid-load.
    if (!page.isDestroyed()) view.webContents.close();
    isolated.protocol.unhandle('tauri');
  }
}

export function readerPrinter() {
  let isolated: Electron.Session | undefined;
  let controller = new AbortController();
  let pending = Promise.resolve();
  let jobs = 0;
  return {
    async print(html: unknown) {
      if (typeof html !== 'string' || !html || Buffer.byteLength(html) > limit) throw new Error('Invalid print document.');
      if (jobs >= 4) throw new Error('PaperTok is already preparing several PDFs.');
      const { signal } = controller;
      jobs++;
      const result = pending.then(() => {
        signal.throwIfAborted();
        return printDocument(isolated ??= printSession(), html, signal);
      });
      pending = result.then(() => undefined, () => undefined);
      try {
        return await result;
      } finally {
        jobs--;
      }
    },
    reset() {
      controller.abort();
      controller = new AbortController();
    },
  };
}
