/** The entire API exposed to PaperTok by the isolated Electron preload. */
export type DesktopReply<T = unknown> = { value: T } | { error: unknown };

export type DesktopPlatform = 'macos' | 'windows' | 'linux';

export interface DesktopBridge {
  platform?: DesktopPlatform;
  zoomFactor(): number;
  invoke<T>(command: string, args: Record<string, unknown>, onEvent?: (message: unknown) => void): Promise<DesktopReply<T>>;
  listen(event: string, callback: (payload: unknown) => void): () => void;
}

export type EditCommand = 'undo' | 'redo' | 'cut' | 'copy' | 'paste' | 'selectAll' | 'copyImage' | 'suggestion';

export interface KeyboardEdit {
  secret: boolean;
  editable: boolean;
  canUndo: boolean;
  canRedo: boolean;
  canCut: boolean;
  canCopy: boolean;
  canSelectAll: boolean;
}

export interface DesktopEditMenu {
  ticket: string;
  commands: { action: EditCommand; enabled: boolean; suggestion?: string }[];
}

/** Two separate apps. Each keeps its own data and only updates from its own feed. */
export type DesktopChannel = 'stable' | 'preview';

export interface DesktopAppInfo {
  channel: DesktopChannel;
  version: string;
  commitSha: string;
  platform: string;
  arch: string;
  packaged: boolean;
}

/** The reply of every `desktop_updater_*` command and the payload of `desktop-updater-state`. */
export interface DesktopUpdaterState {
  channel: DesktopChannel;
  currentVersion: string;
  status: 'idle' | 'checking' | 'available' | 'not-available' | 'downloading' | 'downloaded' | 'installing' | 'error';
  availableVersion?: string;
  releaseDate?: string;
  releaseNotes?: string;
  progressPercent?: number;
  error?: string;
}
