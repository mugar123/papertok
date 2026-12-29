import type { WorkerEnv } from './env.ts';

import { runAuthorReceiptCleanup } from './author-metrics.ts';
import { authorPortraitUploadsConfigured, runAuthorPortraitCleanup } from './author-portrait-upload.ts';
import { runEmailNotificationSchedule } from './email-notifications.ts';
import { PAPER_HARVEST_CRON } from './paper-harvest.ts';
import { PAPER_STORE_PING_CRON, openNextFeedQuotaHour, pingPaperStore } from './paper-store.ts';
import { handleRequest, routeForLog } from './router.ts';
import { captureWorkerException, captureWorkerResponseFailure } from './error-tracking.ts';

export default {
  // Workers Logs keeps console lines only (wrangler.toml turns invocation logs
  // off), so every refusal and failure leaves this one line. Some route
  // handlers log their own console.error line with the detail.
  async fetch(request: Request, env: WorkerEnv, context?: Pick<ExecutionContext, 'waitUntil'>) {
    // An uncaught throw reaches the reader as Cloudflare's 500 page, so it is
    // logged as a 500 too.
    let status = 500;
    try {
      const response = await handleRequest(request, env, context);
      status = response.status;
      captureWorkerResponseFailure(status);
      return response;
    } finally {
      if (status === 429 || status >= 500) {
        console.warn(JSON.stringify({ route: routeForLog(new URL(request.url).pathname), status }));
      }
    }
  },
  async scheduled(controller: Pick<ScheduledController, 'scheduledTime'> & Partial<Pick<ScheduledController, 'cron'>>, env: WorkerEnv, context: Pick<ExecutionContext, 'waitUntil'>) {
    // Returned rather than handed to waitUntil, so a failed ping escapes to
    // the error report (instrumentation.ts).
    if (controller.cron === PAPER_STORE_PING_CRON) {
      if (authorPortraitUploadsConfigured(env) && Math.floor(controller.scheduledTime / 60000) % 10 === 0) {
        // Nothing reports a rejection inside waitUntil, so this one is caught here.
        context.waitUntil(runAuthorPortraitCleanup(env, controller.scheduledTime).then(result => {
          if (result?.deferred) console.warn('Author portrait cleanup deferred entries', result.deferred);
        }, (error: unknown) => { captureWorkerException(error, 'schedule'); }));
      }
      if (new Date(controller.scheduledTime).getUTCMinutes() === 59) {
        context.waitUntil(openNextFeedQuotaHour(env, controller.scheduledTime).catch((error: unknown) => {
          console.warn('Next hour feed quota ledger did not open', error);
        }));
      }
      return pingPaperStore(env);
    }
    if (controller.cron === PAPER_HARVEST_CRON) {
      // One instance per UTC day: a repeated trigger finds the id taken.
      const id = `harvest-${new Date(controller.scheduledTime).toISOString().slice(0, 10)}`;
      if (env.PAPER_HARVEST) context.waitUntil(env.PAPER_HARVEST.create({ id }).then(() => undefined, (error: unknown) => console.error('Paper harvest did not start', error)));
      else console.error('Paper harvest did not start: PAPER_HARVEST is not bound');
      // Once a day: one Firestore read when nothing has expired.
      context.waitUntil(runAuthorReceiptCleanup(env, controller.scheduledTime));
      return;
    }
    context.waitUntil(runEmailNotificationSchedule(env, controller.scheduledTime));
  },
};
