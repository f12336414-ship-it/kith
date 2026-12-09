import {
  detectEmailProviderByAddress,
  getEmailProviderPreset,
  isEmailProviderId,
  isValidEmailAddress,
  normalizeMailPort,
  sanitizeMailHost,
} from '../../contracts/email-presets.js';
import type { EmailAccountConfig, EmailProviderId } from '../../contracts/email-types.js';

const MAX_EMAIL_ACCOUNTS = 50;

function sanitizeIdSlug(raw: string, fallback: string): string {
  const cleaned = raw
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 48);
  return cleaned || fallback;
}

function sanitizeSecretKey(raw: unknown, id: string, seenKeys: Set<string>): string {
  const baseRaw = typeof raw === 'string' && raw.trim() ? raw.trim().toUpperCase() : `EMAIL_${id.toUpperCase()}_PASSWORD`;
  let base = baseRaw.replace(/[^A-Z0-9_]+/g, '_').replace(/^_+|_+$/g, '');
  if (!base.startsWith('EMAIL_')) base = `EMAIL_${base}`;
  if (!base.endsWith('_PASSWORD')) base = `${base}_PASSWORD`;
  base = base.slice(0, 64);
  let key = base;
  let n = 2;
  while (seenKeys.has(key)) {
    key = `${base.slice(0, 56)}_${n}`;
    n += 1;
  }
  seenKeys.add(key);
  return key;
}

export function sanitizeEmails(list: EmailAccountConfig[]): EmailAccountConfig[] {
  const out: EmailAccountConfig[] = [];
  const seenIds = new Set<string>();
  const seenSecretKeys = new Set<string>();

  for (const item of list.slice(0, MAX_EMAIL_ACCOUNTS)) {
    if (!item || typeof item !== 'object') continue;
    if (!isValidEmailAddress(item.email)) continue;
    const email = item.email.trim().toLowerCase();

    const detected = detectEmailProviderByAddress(email);
    const provider: EmailProviderId = isEmailProviderId(item.provider)
      ? item.provider
      : (detected?.id ?? 'custom');
    const preset = getEmailProviderPreset(provider) ?? detected;

    const imapHost = sanitizeMailHost(item.imapHost) || preset?.imapHost || '';
    const smtpHost = sanitizeMailHost(item.smtpHost) || preset?.smtpHost || '';
    if (!imapHost || !smtpHost) continue;

    const imapPort = normalizeMailPort(item.imapPort, preset?.imapPort ?? 993);
    const smtpPort = normalizeMailPort(item.smtpPort, preset?.smtpPort ?? 465);
    const imapSecure = item.imapSecure !== undefined ? Boolean(item.imapSecure) : (preset?.imapSecure ?? true);
    const smtpSecure = item.smtpSecure !== undefined ? Boolean(item.smtpSecure) : (preset?.smtpSecure ?? true);

    const rawId = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : email.replace('@', '_');
    const baseId = sanitizeIdSlug(rawId, 'mail');
    let id = baseId;
    let n = 2;
    while (seenIds.has(id)) {
      id = `${baseId.slice(0, 42)}_${n}`;
      n += 1;
    }
    seenIds.add(id);

    const secretKey = sanitizeSecretKey(item.secretKey, id, seenSecretKeys);
    const label = (typeof item.label === 'string' ? item.label.trim() : '') || email;
    const username = typeof item.username === 'string' && item.username.trim() ? item.username.trim().slice(0, 254) : undefined;
    const lastVerifiedAt = typeof item.lastVerifiedAt === 'string' && item.lastVerifiedAt.trim() ? item.lastVerifiedAt.trim() : undefined;
    const note = typeof item.note === 'string' && item.note.trim() ? item.note.trim().slice(0, 200) : undefined;

    out.push({
      id,
      label: label.slice(0, 80),
      email,
      ...(username && username.toLowerCase() !== email ? { username } : {}),
      provider,
      imapHost,
      imapPort,
      imapSecure,
      smtpHost,
      smtpPort,
      smtpSecure,
      secretKey,
      isDefault: Boolean(item.isDefault),
      ...(item.useProxy ? { useProxy: true } : {}),
      ...(lastVerifiedAt ? { lastVerifiedAt } : {}),
      ...(note ? { note } : {}),
    });
  }

  let defaultAssigned = false;
  for (const acc of out) {
    if (acc.isDefault && !defaultAssigned) {
      defaultAssigned = true;
    } else {
      acc.isDefault = false;
    }
  }
  if (!defaultAssigned && out.length > 0) {
    out[0].isDefault = true;
  }

  return out;
}
