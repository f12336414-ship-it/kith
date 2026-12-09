import type { BrowserLaunchResult } from './runtime-types.js';

export interface BrowserLauncherPort {
  readonly cdpUrl: string;
  isRunning(): Promise<boolean>;
  openUrl(url: string): Promise<BrowserLaunchResult>;
}

export interface ObservabilityUiPort {
  createAutoLoginRedirect(
    requestHost?: string,
    targetPath?: string
  ): Promise<{ location: string; setCookies: string[] }>;
}
