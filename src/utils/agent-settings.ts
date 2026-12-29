import type { AgentBinaryOverrides, AgentId } from '../models/agent-bridge.ts';
import { isAgentModelId, NO_PROJECT_ID } from '../models/agent-bridge.ts';
import { AGENT_IDS } from '../models/agent-thread.ts';
import { getAgentSettingsStorageKey } from './user-scoped-storage.ts';

type ScopedStorage = Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>;

// How one account set up its own agent on this Mac: one key per account, so
// sign-out (clearUserScopedStorage) sweeps it with the account's other keys.

export const AGENT_PANEL_WIDTH_DEFAULT = 400;
export const AGENT_PANEL_WIDTH_MIN = 320;
export const AGENT_PANEL_WIDTH_MAX = 640;

/** What the reader lets their agent do in their PaperTok account. */
export interface AgentPermissions {
  /** Read the account's lists and feeds. */
  readAccount: boolean;
  createLists: boolean;
  createFeeds: boolean;
  /** Highlight passages of the open paper and add notes to them, in the reader's own highlights. */
  annotatePaper: boolean;
  /** Read the open paper's local LaTeX source project, including source notes, and edit a private copy of it. */
  editPaperSource: boolean;
}

export interface AgentSettings {
  /** The width the reader dragged the panel to, in CSS pixels. */
  panelWidth: number;
  /** The agent a new chat starts with; null picks the first one that is ready. */
  defaultAgent: AgentId | null;
  enabledAgents: Record<AgentId, boolean>;
  /** The model the reader last picked for each agent; an absent agent answers with its own default. */
  models: Partial<Record<AgentId, string>>;
  permissions: AgentPermissions;
  /** Paths to an agent's binary the reader set by hand. */
  binaryOverrides: AgentBinaryOverrides;
  /** The project the panel was last on. */
  lastProjectId: string;
}

export type AgentSettingsPatch = Partial<Omit<AgentSettings, 'enabledAgents' | 'models' | 'permissions'>> & {
  enabledAgents?: Partial<Record<AgentId, boolean>>;
  models?: Partial<Record<AgentId, string>>;
  permissions?: Partial<AgentPermissions>;
};

const MAX_PATH_LENGTH = 1024;
const MAX_PROJECT_ID_LENGTH = 128;

const defaults = (): AgentSettings => ({
  panelWidth: AGENT_PANEL_WIDTH_DEFAULT,
  defaultAgent: null,
  enabledAgents: { claude: true, codex: true, antigravity: true },
  models: {},
  permissions: { readAccount: true, createLists: true, createFeeds: true, annotatePaper: true, editPaperSource: true },
  binaryOverrides: {},
  lastProjectId: NO_PROJECT_ID,
});

const listeners = new Set<() => void>();
/** The settings each account last read as, handed out again while the stored text is the same. */
const lastRead = new Map<string, { raw: string | null; settings: AgentSettings }>();
/** Settings storage refused (full or locked), kept for the session instead. */
const unsaved = new Map<string, AgentSettings>();

function getStorage(storage?: ScopedStorage | null) {
  if (storage) return storage;
  if (typeof window === 'undefined') return null;
  return window.localStorage;
}

const isRecord = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

const isAgentId = (value: unknown): value is AgentId => AGENT_IDS.includes(value as AgentId);

export function clampAgentPanelWidth(width: number) {
  return Math.round(Math.min(AGENT_PANEL_WIDTH_MAX, Math.max(AGENT_PANEL_WIDTH_MIN, width)));
}

/** The widths a click on the panel's edge steps through: a way to resize it without dragging. */
const AGENT_PANEL_WIDTH_STEPS = [AGENT_PANEL_WIDTH_MIN, AGENT_PANEL_WIDTH_DEFAULT, 520, AGENT_PANEL_WIDTH_MAX];
/** Less wider than this is not a step a reader would notice. */
const AGENT_PANEL_STEP_SLACK = 8;

/**
 * The width a click on the panel's edge gives it: the next step wider than
 * `width`, no wider than `widest` (what the window allows now), and after the
 * widest the narrowest again.
 */
export function nextAgentPanelWidth(width: number, widest: number) {
  const steps = [...new Set(AGENT_PANEL_WIDTH_STEPS.map(step => Math.max(AGENT_PANEL_WIDTH_MIN, Math.min(step, widest))))];
  return steps.find(step => step > width + AGENT_PANEL_STEP_SLACK) ?? AGENT_PANEL_WIDTH_MIN;
}

/** Stored settings with every field checked; a missing or malformed field takes its default. */
function normalize(value: unknown): AgentSettings {
  const settings = defaults();
  if (!isRecord(value)) return settings;
  if (typeof value.panelWidth === 'number' && Number.isFinite(value.panelWidth)) settings.panelWidth = clampAgentPanelWidth(value.panelWidth);
  if (isAgentId(value.defaultAgent)) settings.defaultAgent = value.defaultAgent;
  if (isRecord(value.enabledAgents)) {
    for (const id of AGENT_IDS) {
      if (typeof value.enabledAgents[id] === 'boolean') settings.enabledAgents[id] = value.enabledAgents[id];
    }
  }
  if (isRecord(value.models)) {
    for (const id of AGENT_IDS) {
      if (isAgentModelId(value.models[id])) settings.models[id] = value.models[id];
    }
  }
  if (isRecord(value.permissions)) {
    for (const name of ['readAccount', 'createLists', 'createFeeds', 'annotatePaper', 'editPaperSource'] as const) {
      if (typeof value.permissions[name] === 'boolean') settings.permissions[name] = value.permissions[name];
    }
  }
  if (isRecord(value.binaryOverrides)) {
    for (const id of AGENT_IDS) {
      const path = value.binaryOverrides[id];
      if (typeof path === 'string' && path.trim() && path.length <= MAX_PATH_LENGTH) settings.binaryOverrides[id] = path.trim();
    }
  }
  if (typeof value.lastProjectId === 'string' && value.lastProjectId && value.lastProjectId.length <= MAX_PROJECT_ID_LENGTH) {
    settings.lastProjectId = value.lastProjectId;
  }
  return settings;
}

/** What a window with no account reads: one object, so a store can hand it out unchanged. */
const NO_ACCOUNT_SETTINGS = normalize(null);

/**
 * The account's agent settings on this device, every permission on until the
 * reader turns one off. The same object is returned while nothing changed, so
 * it can back `useSyncExternalStore`.
 */
export function readAgentSettings(userId: string | null | undefined, storage?: ScopedStorage | null): AgentSettings {
  const key = getAgentSettingsStorageKey(userId);
  if (!key) return NO_ACCOUNT_SETTINGS;
  const kept = unsaved.get(key);
  if (kept) return kept;
  const target = getStorage(storage);
  let raw: string | null = null;
  try {
    raw = target?.getItem(key) ?? null;
  } catch {
    // Unreadable storage reads as no settings.
  }
  const last = lastRead.get(key);
  if (last && last.raw === raw) return last.settings;
  let parsed: unknown = null;
  try {
    parsed = raw === null ? null : JSON.parse(raw);
  } catch {
    // Text that is not JSON reads as no settings.
  }
  const settings = normalize(parsed);
  lastRead.set(key, { raw, settings });
  return settings;
}

/** Changes the fields named in `patch` and returns the settings as they now are. */
export function saveAgentSettings(userId: string | null | undefined, patch: AgentSettingsPatch, storage?: ScopedStorage | null): AgentSettings {
  const key = getAgentSettingsStorageKey(userId);
  const current = readAgentSettings(userId, storage);
  if (!key) return current;
  const next = normalize({
    ...current,
    ...patch,
    enabledAgents: { ...current.enabledAgents, ...patch.enabledAgents },
    models: { ...current.models, ...patch.models },
    permissions: { ...current.permissions, ...patch.permissions },
  });
  const raw = JSON.stringify(next);
  try {
    const target = getStorage(storage);
    if (!target) throw new Error('No storage');
    target.setItem(key, raw);
    unsaved.delete(key);
    lastRead.set(key, { raw, settings: next });
  } catch {
    unsaved.set(key, next);
  }
  listeners.forEach(listener => listener());
  return next;
}

/** Hears every change made through `saveAgentSettings` in this window. */
export function subscribeAgentSettings(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

/** The settings an account kept only in memory go with it. */
export function forgetAgentSettings(userId: string | null | undefined) {
  const key = getAgentSettingsStorageKey(userId);
  if (!key) return;
  unsaved.delete(key);
  lastRead.delete(key);
}

/** Sets the path to one agent's program, or with `path` null finds it automatically again. */
export function saveAgentBinaryOverride(userId: string | null | undefined, agent: AgentId, path: string | null, storage?: ScopedStorage | null) {
  const binaryOverrides = { ...readAgentSettings(userId, storage).binaryOverrides };
  if (path === null) delete binaryOverrides[agent];
  else binaryOverrides[agent] = path.trim();
  return saveAgentSettings(userId, { binaryOverrides }, storage);
}

/**
 * Why `text` cannot be saved as the path to an agent's program, or null when
 * it can. Only the form is checked here; Rust checks that the file is there and
 * runs, and reports the agent as `error` when it does not.
 */
export function agentBinaryPathProblem(text: string): 'empty' | 'relative' | 'too_long' | 'control' | null {
  const path = text.trim();
  if (!path) return 'empty';
  if (!path.startsWith('/')) return 'relative';
  if (path.length > MAX_PATH_LENGTH) return 'too_long';
  for (let index = 0; index < path.length; index += 1) {
    const code = path.charCodeAt(index);
    if (code < 32 || code === 127) return 'control';
  }
  return null;
}

/** The agent token scopes these permissions allow, in the Worker's names. */
export function agentTokenScopes(permissions: AgentPermissions) {
  const scopes: Array<'account:read' | 'lists:write' | 'feeds:write'> = [];
  if (permissions.readAccount) scopes.push('account:read');
  if (permissions.createLists) scopes.push('lists:write');
  if (permissions.createFeeds) scopes.push('feeds:write');
  return scopes;
}
