export function streamedRequest(base: Request, ...chunks: (string | Uint8Array)[]) {
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      const encoder = new TextEncoder();
      for (const chunk of chunks) {
        controller.enqueue(typeof chunk === 'string' ? encoder.encode(chunk) : chunk);
      }
      controller.close();
    },
    cancel() { cancelled = true; },
  });
  const init: RequestInit & { duplex: 'half' } = { body, duplex: 'half' };
  return { request: new Request(base, init), cancelled: () => cancelled };
}
