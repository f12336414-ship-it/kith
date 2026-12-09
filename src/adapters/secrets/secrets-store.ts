import fs from 'node:fs';
import path from 'node:path';
import type { SecretsPort } from '../../contracts/ports.js';
import type { MaskedSecretInfo } from '../../contracts/settings-types.js';

function maskValue(val: string): string {
  if (val.length <= 6) return '******';
  return `${val.slice(0, 3)}...${val.slice(-3)}`;
}

export class SecretsStore implements SecretsPort {
  private readonly secrets = new Map<string, string>();
  private readonly envPath: string;

  constructor(workspaceDir: string) {
    this.envPath = path.join(workspaceDir, 'config', 'secrets.env');
    this.reload();
  }

  reload(): void {
    this.secrets.clear();
    if (!fs.existsSync(this.envPath)) return;
    const lines = fs.readFileSync(this.envPath, 'utf8').split(/\r?\n/);
    for (const raw of lines) {
      const line = raw.trim();
      if (!line || line.startsWith('#')) continue;
      const eq = line.indexOf('=');
      if (eq <= 0) continue;
      const key = line.slice(0, eq).trim();
      let val = line.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      if (key) this.secrets.set(key, val);
    }
  }

  get(key: string): string | undefined {
    return this.secrets.get(key) ?? process.env[key];
  }

  pick(keys: string[]): Record<string, string> {
    const out: Record<string, string> = {};
    for (const key of keys) {
      const val = this.get(key);
      if (val !== undefined) out[key] = val;
    }
    return out;
  }

  set(key: string, value: string): void {
    const cleanKey = key.trim().replace(/[^A-Za-z0-9_]/g, '');
    if (!cleanKey) throw new Error('Invalid secret key name.');
    const cleanVal = value.trim();
    if (!cleanVal) {
      this.remove(cleanKey);
      return;
    }
    this.secrets.set(cleanKey, cleanVal);
    this.persist();
  }

  remove(key: string): void {
    this.secrets.delete(key);
    this.persist();
  }

  listMasked(keys: string[]): MaskedSecretInfo[] {
    const allKeys = [...new Set([...keys, ...this.secrets.keys()])];
    return allKeys.map((key) => {
      const val = this.get(key);
      return {
        key,
        configured: Boolean(val),
        masked: val ? maskValue(val) : '',
      };
    });
  }

  private persist(): void {
    fs.mkdirSync(path.dirname(this.envPath), { recursive: true });
    const lines = [...this.secrets.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    const tmp = `${this.envPath}.${process.pid}.tmp`;
    const fd = fs.openSync(tmp, 'w', 0o600);
    try {
      fs.writeFileSync(fd, lines.join('\n') + (lines.length ? '\n' : ''), 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, this.envPath);
  }
}
