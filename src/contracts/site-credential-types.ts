export type SiteCredentialStatus =
  | 'valid'
  | 'invalid_or_expired'
  | 'forbidden'
  | 'not_configured'
  | 'configured_unverified'
  | 'network_error';

export interface SiteCredentialAccountSummary {
  login?: string;
  name?: string;
  id?: number | string;
  type?: string;
}

export interface SiteCredentialCheckItem {
  id: string;
  name: string;
  url: string;
  authMode: 'token' | 'browser';
  secretKey: string;
  configured: boolean;
  status: SiteCredentialStatus;
  liveVerified: boolean;
  statusCode?: number;
  account?: SiteCredentialAccountSummary;
  scopes?: string[];
  tokenExpiration?: string | null;
  rateLimitRemaining?: number;
  detail?: string;
}

export interface SiteCredentialCheckReport {
  checkedAt: string;
  items: SiteCredentialCheckItem[];
  note: string;
}

export interface SiteCredentialCheckPort {
  check(input?: { site?: string }, signal?: AbortSignal): Promise<SiteCredentialCheckReport>;
}

export const TASK_CREDENTIAL_ENV_BY_SITE = {
  github: 'GH_TOKEN',
} as const;

export type TaskCredentialSiteId = keyof typeof TASK_CREDENTIAL_ENV_BY_SITE;
