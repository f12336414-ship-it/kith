import type { BrowserLaunchResult } from './runtime-types.js';

export type BrowserLaunchMode = 'xvfb' | 'headless' | 'desktop';
export type BrowserSessionPhase = 'connecting' | 'attached' | 'recovering' | 'offline' | 'failed';

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserLiveState {
  running: boolean;
  mode: BrowserLaunchMode;
  phase: BrowserSessionPhase;
  tabs: BrowserTabInfo[];
  activeTargetId: string | null;
  desiredUrl?: string;
  message?: string;
}

export interface BrowserEnsureOptions {
  targetId?: string;
  desiredUrl?: string;
}

export interface BrowserSubscribeOptions {
  targetId?: string;
  desiredUrl?: string;
}

export interface BrowserLiveFrame {
  targetId: string;
  dataBase64: string;
  width: number;
  height: number;
  at: string;
}

export type BrowserLiveEvent =
  | { event: 'frame'; data: BrowserLiveFrame }
  | { event: 'tabs'; data: BrowserLiveState }
  | { event: 'error'; data: { message: string } };

export type BrowserLiveAction =
  | { action: 'click'; targetId?: string; x: number; y: number; button?: 'left' | 'right' | 'middle'; clickCount?: number }
  | { action: 'mouse_down'; targetId?: string; x: number; y: number; button?: 'left' | 'right' }
  | { action: 'mouse_move'; targetId?: string; x: number; y: number; buttons?: number }
  | { action: 'mouse_up'; targetId?: string; x: number; y: number; button?: 'left' | 'right' }
  | { action: 'wheel'; targetId?: string; x: number; y: number; deltaX?: number; deltaY: number }
  | { action: 'text'; targetId?: string; text: string }
  | { action: 'key'; targetId?: string; key: string }
  | { action: 'navigate'; targetId?: string; url: string }
  | { action: 'reload'; targetId?: string }
  | { action: 'back'; targetId?: string }
  | { action: 'forward'; targetId?: string }
  | { action: 'switch_tab'; targetId: string }
  | { action: 'new_tab'; url?: string }
  | { action: 'close_tab'; targetId: string };

export interface BrowserLiveViewPort {
  getState(preferredTargetId?: string): Promise<BrowserLiveState>;
  open(url?: string): Promise<BrowserLiveState>;
  ensureTarget(opts?: BrowserEnsureOptions): Promise<BrowserLiveState>;
  dispatchAction(input: BrowserLiveAction): Promise<BrowserLiveState>;
  subscribe(target: string | BrowserSubscribeOptions | undefined, onEvent: (ev: BrowserLiveEvent) => void): () => void;
}

export interface BrowserLauncherPort {
  hideWindow?(): Promise<void>;
  readonly cdpUrl: string;
  readonly mode?: BrowserLaunchMode;
  readonly profileName?: string;
  isRunning(): Promise<boolean>;
  /** Exact current profile/route/browser proof, where managed browser launches are used. */
  verifiedBrowserWs?():Promise<string|null>;
  ensureRunning?(): Promise<boolean>;
  openUrl(url: string): Promise<BrowserLaunchResult>;
  dispose?(): void;
}

export interface BrowserLockPort {
  acquire(ownerId: string, keys: string[], ttlMs?: number): { acquired: boolean };
  renewHeld(): void;
  releaseAll(ownerId: string): number;
  readonly renewalIntervalMs?: number;
}

export interface HumanBrowserLease {
  readonly ownerId: string;
  readonly cdpUrl: string;
  readonly lockAcquired: boolean;
  pinTarget(targetId: string): void;
  unpinTarget(targetId: string): void;
  release(): void;
}

export interface BrowserSessionCoordinatorPort {
  acquireHumanLease(input: {
    ownerId: string;
    cdpUrl: string;
    profileName?: string;
    skipLock?: boolean;
    targetId?: string;
  }): HumanBrowserLease;
  beginTaskLease(cdpUrl: string, maxIdleTabs?: number): Promise<() => Promise<void>>;
  getProtectedTargetIds(cdpUrl: string): ReadonlySet<string>;
  dispose(): void;
}

export interface SiteBrowserVerifyItem {
  id: string;
  name: string;
  url: string;
  authMode: 'browser' | 'token';
  status: 'logged_in' | 'needs_login' | 'token_configured' | 'browser_offline' | 'login_unverified';
  loggedIn: boolean;
  matchedCookie?: string;
}

export interface SiteBrowserVerifyReport {
  browserRunning: boolean;
  loginStateVerified: boolean;
  checkedAt: string;
  items: SiteBrowserVerifyItem[];
  needsLogin: string[];
}

export interface ObservabilityUiPort {
  createAutoLoginRedirect(
    requestHost?: string,
    targetPath?: string
  ): Promise<{ location: string; setCookies: string[] }>;
}
