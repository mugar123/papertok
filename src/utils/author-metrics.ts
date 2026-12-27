export const AUTHOR_METRICS_DEFAULT = true;
export const AUTHOR_METRIC_CONSENT = 'authorMetricConsent';
export const AUTHOR_METRIC_RECEIPTS = 'authorMetricReceipts';
export const AUTHOR_METRIC_SAVE_PATH = '/author-metrics/save';
export const AUTHOR_METRIC_RECEIPT_SLOTS = Array.from({ length: 50 }, (_, index) =>
  `slot-${String(index).padStart(2, '0')}`);
