import type { AcpPreset } from './settings-types.js';

export type BuiltinAcpPreset = Exclude<AcpPreset, 'custom'>;

export interface CliOAuthSpec {
  requiresLinuxPty?: boolean;
  ptyCommand?: string;
  directArgs?: string[];
  urlPattern: string;
  lineEnding: '\r' | '\n';
  settleMs: number;
  defaultLabel: string;
  accountFallbackLabel: string;
  credSubdir: string[];
  copyOnlyFiles?: string[];
  extraHomeFiles?: string[];
  seedGeminiOAuthSettings?: boolean;
}

export interface CliProviderSpec {
  id: BuiltinAcpPreset;
  displayName: string;
  detectBinary: string;
  unixCmd: string;
  winCmd: string;
  winUsesCmdShim?: boolean;
  winNpmEntryJs?: string;
  acpArgs: string[];
  loginCmd: string;
  apiKeySecrets: string[];
  extraEnvKeys?: string[];
  authCheckFiles: string[][];
  accountJson?: { relPath: string[]; field: string };
  oauthAuthMethod?: string;
  onlyApiKeyAuthMethod?: string;
  oauth?: CliOAuthSpec;
}

export const CLI_PROVIDERS: readonly CliProviderSpec[] = [
  {
    id: 'agy',
    displayName: 'Antigravity CLI',
    detectBinary: 'agy',
    unixCmd: 'agy',
    winCmd: 'agy.exe',
    acpArgs: ['acp', '--include-default-customizations=false', '--disable-telemetry'],
    loginCmd: 'agy acp --login',
    apiKeySecrets: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    extraEnvKeys: ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL'],
    authCheckFiles: [['.gemini', 'antigravity-cli', 'antigravity-oauth-token']],
    accountJson: { relPath: ['meta.json'], field: 'account' },
    onlyApiKeyAuthMethod: 'gemini-api-key',
    oauth: {
      requiresLinuxPty: true,
      ptyCommand: 'agy acp --login',
      urlPattern: 'https:\\/\\/accounts\\.google\\.com\\/o\\/oauth2\\/(?:v2\\/)?auth\\?[^\\s"\'<>]+',
      lineEnding: '\r',
      settleMs: 400,
      defaultLabel: 'Google 账号授权',
      accountFallbackLabel: 'Antigravity 账号',
      credSubdir: ['.gemini', 'antigravity-cli'],
      copyOnlyFiles: ['antigravity-oauth-token', 'settings.json'],
    },
  },
  {
    id: 'gemini',
    displayName: 'Gemini CLI',
    detectBinary: 'gemini',
    unixCmd: 'gemini',
    winCmd: 'gemini.cmd',
    winUsesCmdShim: true,
    winNpmEntryJs: '@google/gemini-cli/bundle/gemini.js',
    acpArgs: ['--acp'],
    loginCmd: 'gemini',
    apiKeySecrets: ['GEMINI_API_KEY', 'GOOGLE_API_KEY'],
    extraEnvKeys: ['GOOGLE_CLOUD_PROJECT', 'GOOGLE_CLOUD_LOCATION', 'GOOGLE_GENAI_USE_VERTEXAI', 'GOOGLE_GEMINI_BASE_URL'],
    authCheckFiles: [['.gemini', 'oauth_creds.json']],
    accountJson: { relPath: ['.gemini', 'google_accounts.json'], field: 'active' },
    oauthAuthMethod: 'oauth-personal',
    oauth: {
      requiresLinuxPty: true,
      ptyCommand: 'NO_BROWSER=true gemini',
      urlPattern: 'https:\\/\\/accounts\\.google\\.com\\/o\\/oauth2\\/(?:v2\\/)?auth\\?[^\\s"\'<>]+',
      lineEnding: '\r',
      settleMs: 1200,
      defaultLabel: 'Google 账号授权',
      accountFallbackLabel: 'Google 账号',
      credSubdir: ['.gemini'],
      seedGeminiOAuthSettings: true,
    },
  },
  {
    id: 'codex',
    displayName: 'Codex CLI',
    detectBinary: 'codex',
    unixCmd: 'codex',
    winCmd: 'codex.cmd',
    winUsesCmdShim: true,
    winNpmEntryJs: '@openai/codex/bin/codex.js',
    acpArgs: ['--acp'],
    loginCmd: 'codex login',
    apiKeySecrets: ['OPENAI_API_KEY'],
    authCheckFiles: [['.codex', 'auth.json']],
  },
  {
    id: 'claude',
    displayName: 'Claude CLI',
    detectBinary: 'claude',
    unixCmd: 'claude',
    winCmd: 'claude.cmd',
    winUsesCmdShim: true,
    winNpmEntryJs: '@anthropic-ai/claude-code/cli.js',
    acpArgs: ['--acp'],
    loginCmd: 'claude login',
    apiKeySecrets: ['ANTHROPIC_API_KEY'],
    authCheckFiles: [['.claude', '.credentials.json'], ['.claude.json']],
    oauth: {
      directArgs: ['auth', 'login'],
      urlPattern: 'https:\\/\\/(?:claude\\.ai|console\\.anthropic\\.com)\\/[^\\s"\'<>]+',
      lineEnding: '\n',
      settleMs: 400,
      defaultLabel: 'Claude 账号授权',
      accountFallbackLabel: 'Claude 账号',
      credSubdir: ['.claude'],
      extraHomeFiles: ['.claude.json'],
    },
  },
  {
    id: 'opencode',
    displayName: 'OpenCode CLI',
    detectBinary: 'opencode',
    unixCmd: 'opencode',
    winCmd: 'opencode.cmd',
    winUsesCmdShim: true,
    acpArgs: ['--acp'],
    loginCmd: 'opencode auth login',
    apiKeySecrets: ['OPENAI_API_KEY', 'ANTHROPIC_API_KEY', 'GEMINI_API_KEY'],
    authCheckFiles: [['.local', 'share', 'opencode', 'auth.json']],
  },
];

const PROVIDER_MAP = new Map<string, CliProviderSpec>(CLI_PROVIDERS.map((p) => [p.id, p]));

export function getCliProvider(preset: string): CliProviderSpec | undefined {
  return PROVIDER_MAP.get(preset);
}
