import type { BrowserLaunchResult } from './runtime-types.js';

export type BrowserLaunchMode = 'xvfb' | 'headless' | 'desktop';

export interface BrowserTabInfo {
  id: string;
  title: string;
  url: string;
  active: boolean;
}

export interface BrowserLiveState {
  running: boolean;
  mode: BrowserLaunchMode;
  tabs: BrowserTabInfo[];
  activeTargetId: string | null;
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
  dispatchAction(input: BrowserLiveAction): Promise<BrowserLiveState>;
  subscribe(targetId: string | undefined, onEvent: (ev: BrowserLiveEvent) => void): () => void;
}

export interface BrowserLauncherPort {
  readonly cdpUrl: string;
  readonly mode?: BrowserLaunchMode;
  isRunning(): Promise<boolean>;
  ensureRunning?(): Promise<boolean>;
  openUrl(url: string): Promise<BrowserLaunchResult>;
  dispose?(): void;
}

export interface SiteBrowserVerifyItem {
  id: string;
  name: string;
  url: string;
  authMode: 'browser' | 'token';
  status: 'logged_in' | 'needs_login' | 'token_configured' | 'browser_offline';
  loggedIn: boolean;
  matchedCookie?: string;
}

export interface SiteBrowserVerifyReport {
  browserRunning: boolean;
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
