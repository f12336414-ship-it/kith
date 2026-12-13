import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { SecretsPort } from '../../contracts/ports.js';
import type { MaskedSecretInfo } from '../../contracts/settings-types.js';

function maskValue(val: string): string {
  if (val.length <= 6) return '******';
  return `${val.slice(0, 3)}...${val.slice(-3)}`;
}

const MODEL_KEY = /^KITH_MODEL_/i;

export class SecretsStore implements SecretsPort {
  private secrets = new Map<string, string>();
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
        if (val.startsWith('"')) {
          try { val = JSON.parse(val) as string; }
          catch { val = val.slice(1, -1); }
        } else val = val.slice(1, -1);
      }
      if (key) this.secrets.set(key, val);
    }
  }

  readonly modelKeys = {
    get: (name: string) => MODEL_KEY.test(name) ? this.secrets.get(name) : undefined,
    set: (name: string, value: string) => {
      if (!/^KITH_MODEL_[A-Z0-9_]+$/.test(name) || !value.trim()) throw new Error('Invalid model key');
      this.persist(new Map(this.secrets).set(name, value.trim()));
    },
    remove: (name: string) => {
      if (!MODEL_KEY.test(name)) throw new Error('Invalid model key');
      this.removeStored(name);
    },
  };

  get(key: string): string | undefined {
    if (MODEL_KEY.test(key)) return undefined;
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
    if (!cleanKey || MODEL_KEY.test(cleanKey)) throw new Error('Invalid secret key name.');
    const cleanVal = value.trim();
    if (!cleanVal) {
      this.remove(cleanKey);
      return;
    }
    this.persist(new Map(this.secrets).set(cleanKey, cleanVal));
  }

  remove(key: string): void {
    if (MODEL_KEY.test(key)) throw new Error('Reserved key name');
    this.removeStored(key);
  }

  private removeStored(key: string): void {
    const next = new Map(this.secrets);
    if (next.delete(key)) this.persist(next);
  }

  listMasked(keys: string[]): MaskedSecretInfo[] {
    const allKeys = [...new Set([...keys, ...this.secrets.keys()])];
    return allKeys.filter(key => !MODEL_KEY.test(key)).map((key) => {
      const val = this.get(key);
      return {
        key,
        configured: Boolean(val),
        masked: val ? maskValue(val) : '',
      };
    });
  }

  private persist(next: Map<string, string>): void {
    fs.mkdirSync(path.dirname(this.envPath), { recursive: true });
    const lines = [...next.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([k, v]) => `${k}=${JSON.stringify(v)}`);
    const tmp = `${this.envPath}.${randomUUID()}.tmp`;
    try {
      fs.writeFileSync(tmp, lines.join('\n') + (lines.length ? '\n' : ''), { encoding: 'utf8', flag: 'wx', mode: 0o600, flush: true });
      fs.renameSync(tmp, this.envPath);
      this.secrets = next;
    } finally {
      fs.rmSync(tmp, { force: true });
    }
  }
}
