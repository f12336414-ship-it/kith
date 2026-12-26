const SECRET_PATTERNS: Array<{ pattern: RegExp; replacement: string }> = [
  { pattern: /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, replacement: '[REDACTED_PRIVATE_KEY]' },
  { pattern: /\b(sk-[A-Za-z0-9_-]{16,})\b/g, replacement: '[REDACTED_API_KEY]' },
  { pattern: /\b(AIza[0-9A-Za-z_-]{20,})\b/g, replacement: '[REDACTED_GOOGLE_KEY]' },
  { pattern: /\b(gh[pousr]_[A-Za-z0-9_]{20,})\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\b(github_pat_[A-Za-z0-9_]{20,})\b/g, replacement: '[REDACTED_GITHUB_TOKEN]' },
  { pattern: /\b(xox[baprs]-[0-9A-Za-z-]{16,})\b/g, replacement: '[REDACTED_SLACK_TOKEN]' },
  { pattern: /\b(kms_g_[A-Za-z0-9._~+/=-]{8,})\b/g, replacement: '[REDACTED_MEMORY_GRANT]' },
  { pattern: /(\bBearer\s+)[A-Za-z0-9._~+/=-]{16,}/gi, replacement: '$1[REDACTED_BEARER]' },
  { pattern: /(\b(?:api[_-]?key|token|secret|password|passwd|auth[_-]?token)\s*[:=]\s*['"]?)(?!\[REDACTED)([^\s'"`]{8,})/gi, replacement: '$1[REDACTED]' },
];

export function redactSecrets(input: string): string {
  let out = input;
  for (const { pattern, replacement } of SECRET_PATTERNS) {
    out = out.replace(pattern, replacement);
  }
  return out;
}

export function redactJson(input: unknown): string {
  return JSON.stringify(input, (key, value: unknown) => {
    if (/^(?:(?:api|access|refresh|auth|bot|client|private)[_-]?(?:key|secret|token)|secret|token|password|passwd)$/i.test(key) && value != null) {
      return '[REDACTED]';
    }
    return typeof value === 'string' ? redactSecrets(value) : value;
  });
}

export function shouldOffloadArtifact(text: string, maxBytes = 4096): boolean {
  return Buffer.byteLength(text, 'utf8') > maxBytes;
}
