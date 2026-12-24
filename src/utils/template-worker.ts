import { planTemplate } from './template-source.ts';

export type TemplateRequest = Parameters<typeof planTemplate>;

// Finding every passage of a long paper in its source takes about a second: too long to stop the page for.
self.addEventListener('message', ({ data }: MessageEvent<TemplateRequest>) => {
  self.postMessage(planTemplate(...data));
});
