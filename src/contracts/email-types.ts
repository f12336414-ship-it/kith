export const MAX_EMAIL_ACCOUNTS = 50;

export type EmailProviderId =
  | 'qq'
  | '163'
  | '126'
  | 'yeah'
  | 'gmail'
  | 'outlook'
  | 'icloud'
  | 'exmail_qq'
  | 'aliyun'
  | 'alimail'
  | 'feishu'
  | 'custom';

export interface EmailProviderPreset {
  id: EmailProviderId;
  label: string;
  domains: string[];
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  authHint: string;
  defaultUseProxy?: boolean;
}

export interface EmailAccountConfig {
  id: string;
  label: string;
  email: string;
  username?: string;
  provider: EmailProviderId;
  imapHost: string;
  imapPort: number;
  imapSecure: boolean;
  smtpHost: string;
  smtpPort: number;
  smtpSecure: boolean;
  secretKey: string;
  isDefault: boolean;
  useProxy?: boolean;
  lastVerifiedAt?: string;
  note?: string;
}

export interface EmailAccountSummary {
  id: string;
  label: string;
  email: string;
  provider: EmailProviderId;
  isDefault: boolean;
  hasPassword: boolean;
  maskedPassword?: string;
  useProxy?: boolean;
  lastVerifiedAt?: string;
  note?: string;
}

export interface EmailMessageSummary {
  uid: number;
  folder: string;
  subject: string;
  from: string;
  to: string[];
  date?: string;
  seen: boolean;
  hasAttachments: boolean;
  snippet?: string;
}

export interface EmailAttachmentInfo {
  filename: string;
  contentType: string;
  size: number;
}

export interface EmailMessageDetail extends EmailMessageSummary {
  cc: string[];
  messageId?: string;
  text: string;
  attachments: EmailAttachmentInfo[];
  truncated?: boolean;
}

export interface EmailListInput {
  account?: string;
  folder?: string;
  query?: string;
  unseenOnly?: boolean;
  limit?: number;
}

export interface EmailReadInput {
  account?: string;
  folder?: string;
  uid: number;
  /** Host-attested IMAP mailbox epoch for reads originating from a durable Goal event. */
  expectedUidValidity?: string;
  maxChars?: number;
}

export interface EmailSendInput {
  account?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  text: string;
  html?: string;
  replyTo?: string;
  /** Host-generated stable Message-ID for durable effect verification. */
  messageId?:string;
}

export interface EmailSendResult {
  ok: boolean;
  accountId: string;
  from: string;
  to: string[];
  messageId: string;
  accepted: string[];
  rejected: string[];
}

export interface EmailTestInput {
  accountId?: string;
  account?: Partial<EmailAccountConfig>;
  password?: string;
}

export interface EmailTestResult {
  ok: boolean;
  latencyMs: number;
  imapOk: boolean;
  smtpOk: boolean;
  mailboxCount?: number;
  detail: string;
  actionHint?: string;
}

export interface EmailInboxCursor {
  mailboxId: string;
  uidValidity: string;
  throughUid: number;
}

export interface EmailInboxPollResult {
  baseline: boolean;
  syncMethod: 'uidnext' | 'last-uid';
  cursor: EmailInboxCursor;
  messages: EmailMessageSummary[];
}
/** Host-issued execution guard; never comes from model or user tool arguments. */
export interface EmailReadGuard {
  signal:AbortSignal;
  confirm:()=>boolean;
}

export interface EmailPort {
  listAccounts(): EmailAccountSummary[];
  pollInbox(accountId: string, cursor?: EmailInboxCursor,guard?:EmailReadGuard): Promise<EmailInboxPollResult>;
  listMessages(input: EmailListInput,guard?:EmailReadGuard): Promise<{
    account: EmailAccountSummary;
    folder: string;
    total: number;
    messages: EmailMessageSummary[];
  }>;
  readMessage(input: EmailReadInput,guard?:EmailReadGuard): Promise<{
    account: EmailAccountSummary;
    message: EmailMessageDetail;
  }>;
  senderIdentity(selector?: string): { id: string; email: string };
  sendEmail(input: EmailSendInput, guard?:EmailReadGuard): Promise<EmailSendResult>;
  findSentMessage?(account:string,messageId:string,guard?:EmailReadGuard):Promise<{messageId:string;from:string;to:string[];subject:string;text:string}|null>;
  testAccount(input: EmailTestInput): Promise<EmailTestResult>;
}

export interface EmailAccountsPort {
  views(): Array<EmailAccountConfig & { hasPassword: boolean; maskedPassword?: string }>;
  save(raw: Record<string, unknown>, password?: string): { id: string } | { status: number; error: string };
  remove(id: string): boolean;
  setDefault(id: string): boolean;
  markVerified(id: string, key: string): void;
}
