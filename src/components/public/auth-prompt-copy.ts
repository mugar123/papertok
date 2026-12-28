const lede = 'Like and save papers, follow authors, and get a feed that learns what you read.';
const COPY = Object.freeze({
  default: {
    title: 'Join PaperTok',
    lede,
  },
  related: {
    title: 'Connections need an account',
    lede,
  },
  explorer_search: {
    title: 'Search and filters need an account',
    lede,
  },
});

// Reasons without a prompt of their own, click events and papers all use the default prompt.
export function normalizeAuthReason(value: unknown) {
  return typeof value === 'string' && Object.hasOwn(COPY, value) ? value as keyof typeof COPY : 'default';
}

// The prompt-view event for a dialog mount, or null when the mount is the
// sign-in a redirect return restored: that reader opened sign-in once already.
export function authPromptViewParams(reason: unknown, restored: boolean) {
  return restored ? null : { surface: 'auth_prompt', reason: normalizeAuthReason(reason) };
}

export function authPromptCopy(reason: unknown) {
  return COPY[normalizeAuthReason(reason)];
}
