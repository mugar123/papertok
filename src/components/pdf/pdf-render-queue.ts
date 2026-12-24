export interface PdfRenderTicket {
  /** Give PDF.js's next raster chunk back to the queue. */
  yield: (resume: () => void) => void;
  finish: () => void;
  /** The caller cancels its PDF.js task before releasing this ticket. */
  cancel: () => void;
}

interface Job extends PdfRenderTicket {
  priority: () => number;
  run: () => void;
  live: boolean;
}

/**
 * Where a page lies from the visible part of its scroller: `distance` in CSS pixels (0 on screen),
 * and whether it is `ahead`, in the direction the reader is scrolling.
 */
export type PagePlace = { distance: number; ahead: boolean };

/**
 * The order pages are worked on, lowest first; Infinity waits. A page's drawing (`raster`) comes
 * before its text layer (`text`), which waits as if it lay half the reach further: the next page
 * coming on screen is drawn before the selectable text of the one already read. A page behind the
 * reader's direction counts twice its distance. Beyond `reach`, or where it cannot be placed
 * (`null`, a scroller with no height), a page is not worked on at all.
 */
export function renderPriority(place: PagePlace | null, reach: number, stage: 'raster' | 'text') {
  if (!place || place.distance > reach) return Infinity;
  const weighed = place.ahead ? place.distance : place.distance * 2;
  return stage === 'raster' ? weighed : weighed + reach / 2;
}

/** One raster permit per document; visible pages can pass prefetch work at each PDF.js yield. */
export function createPdfRenderQueue() {
  const pending = new Set<Job>();
  let active: Job | null = null;
  let scheduled = false;
  let held = false;

  function refresh() {
    if (active || scheduled || held) return;
    scheduled = true;
    // Observer callbacks for the same layout get to enqueue before choosing a page.
    queueMicrotask(() => {
      scheduled = false;
      if (active || held) return;
      let next: Job | null = null;
      let lowest = Infinity;
      for (const job of pending) {
        const priority = job.priority();
        if (Number.isFinite(priority) && priority < lowest) {
          next = job;
          lowest = priority;
        }
      }
      if (!next) return;
      pending.delete(next);
      active = next;
      next.run();
    });
  }

  return {
    refresh,
    /**
     * While held, nothing starts or resumes: work in progress stops at its next yield and waits,
     * as work not yet started does, until the queue is let go.
     */
    hold(hold: boolean) {
      held = hold;
      refresh();
    },
    /** A non-finite priority parks work until a later refresh or yield. */
    request(priority: () => number, start: (ticket: PdfRenderTicket) => void): PdfRenderTicket {
      const job: Job = {
        priority,
        run: () => start(job),
        live: true,
        yield(resume) {
          if (!job.live || active !== job) return;
          active = null;
          job.run = resume;
          pending.add(job);
          refresh();
        },
        finish() {
          if (!job.live) return;
          job.live = false;
          pending.delete(job);
          if (active === job) active = null;
          refresh();
        },
        cancel() { job.finish(); },
      };
      pending.add(job);
      refresh();
      return job;
    },
  };
}
