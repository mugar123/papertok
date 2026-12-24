import type { AgentId, AgentStatus, AgentUsageWindow } from '../models/agent-bridge.ts';

// How the reader's own agents are named in Settings › Agents and in the
// announcement's setup: their state as a stamp, their plan's usage as the
// agent reports it. Nothing here is counted by PaperTok.

/** Each agent's own page, for an agent that is not installed. Opened in the system browser. */
export const AGENT_SITES: Record<AgentId, string> = {
  claude: 'https://claude.com/product/claude-code',
  codex: 'https://developers.openai.com/codex/cli',
  antigravity: 'https://antigravity.google/',
};

export type AgentStateTone = 'neutral' | 'success' | 'warning';

const STATE_LABELS: Record<AgentStatus['state'], { text: string; tone: AgentStateTone }> = {
  checking: { text: 'Checking', tone: 'neutral' },
  ready: { text: 'Ready', tone: 'success' },
  signed_out: { text: 'Signed out', tone: 'warning' },
  not_installed: { text: 'Not installed', tone: 'neutral' },
  error: { text: 'Error', tone: 'warning' },
};

/**
 * The stamp an agent's row shows. While the bridge looks again (`checking`),
 * or before it has said anything about the agent, it is Checking.
 */
export function agentStateLabel(status: AgentStatus | undefined, checking: boolean) {
  // Antigravity reports its version here and checks sign-in on the first turn.
  if (!checking && status?.id === 'antigravity' && status.state === 'ready') {
    return { text: 'Installed', tone: 'success' as const };
  }
  return STATE_LABELS[checking || !status ? 'checking' : status.state];
}

/** The version and the plan the agent reports, for a mono line: `2.1.320 · MAX`. */
export function agentVersionLine(status: AgentStatus | undefined) {
  return [status?.version, status?.plan?.toUpperCase()].filter(Boolean).join(' · ');
}

/**
 * What the Usage section shows for an agent: its windows, a line saying it
 * does not report usage (`usage: null`), or nothing while its usage is
 * unknown (absent: signed out or not installed) or it listed no window.
 */
export function agentUsageView(status: AgentStatus): { kind: 'unknown' } | { kind: 'not_reported' } | { kind: 'windows'; windows: AgentUsageWindow[] } {
  if (status.usage === null) return { kind: 'not_reported' };
  if (!status.usage || status.usage.length === 0) return { kind: 'unknown' };
  return { kind: 'windows', windows: status.usage };
}

const MINUTES_PER_HOUR = 60;
const MINUTES_PER_DAY = 24 * MINUTES_PER_HOUR;
const MINUTES_PER_WEEK = 7 * MINUTES_PER_DAY;
const KIND_NAMES: Record<string, string> = { session: 'Session', weekly: 'This week', daily: 'Today' };

/** A window's name: from its length when the agent gives one, else from its kind. */
export function usageWindowName(window: AgentUsageWindow) {
  const minutes = window.windowMinutes;
  if (minutes === MINUTES_PER_WEEK) return 'This week';
  if (minutes && minutes % MINUTES_PER_DAY === 0) return minutes === MINUTES_PER_DAY ? '24-hour window' : `${minutes / MINUTES_PER_DAY}-day window`;
  if (minutes && minutes % MINUTES_PER_HOUR === 0) return `${minutes / MINUTES_PER_HOUR}-hour window`;
  if (minutes) return `${minutes}-minute window`;
  return KIND_NAMES[window.kind] ?? window.kind;
}

/**
 * The share of the window used, as a whole percentage. A little use never
 * reads as none, and a window not quite used up never reads as full.
 */
export function usagePercentText(usedPercent: number) {
  if (usedPercent > 0 && usedPercent < 1) return '<1%';
  if (usedPercent > 99 && usedPercent < 100) return '99%';
  return `${Math.round(usedPercent)}%`;
}

const dayKey = (date: Date, timeZone?: string) => {
  // en-CA writes the calendar date as YYYY-MM-DD in any engine.
  const [year, month, day] = new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(date).split('-').map(Number);
  return Date.UTC(year, month - 1, day) / (MINUTES_PER_DAY * 60_000);
};

/**
 * When a window resets, in the reader's time: `resets 14:20` today, `resets
 * Mon 09:00` within the week, `resets Dec 3` later. Null when the agent gave
 * no time, or a time already past, which says nothing about the window now.
 * `timeZone` is the reader's own unless a test names one.
 */
export function usageResetText(resetsAt: string | undefined, now: Date, { locale = 'en-US', timeZone }: { locale?: string; timeZone?: string } = {}) {
  if (!resetsAt) return null;
  const at = new Date(resetsAt);
  if (!Number.isFinite(at.getTime()) || at.getTime() <= now.getTime()) return null;
  const time = new Intl.DateTimeFormat(locale, { timeZone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(at);
  const days = dayKey(at, timeZone) - dayKey(now, timeZone);
  if (days === 0) return `resets ${time}`;
  if (days < 7) return `resets ${new Intl.DateTimeFormat(locale, { timeZone, weekday: 'short' }).format(at)} ${time}`;
  return `resets ${new Intl.DateTimeFormat(locale, { timeZone, month: 'short', day: 'numeric' }).format(at)}`;
}
