import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { sha256Hex } from './tokenizer.js';
import type { AuthContext } from './types.js';

export interface StoredTokenRecord {
  id: string;
  tokenHash: string;
  tokenPrefix: string;
  auth: AuthContext;
  label?: string;
  createdAt: string;
  revokedAt?: string;
}

export interface StoredTokenSummary {
  id: string;
  tokenPrefix: string;
  auth: AuthContext;
  label?: string;
  createdAt: string;
  revokedAt?: string;
}

export interface IssuedToken {
  id: string;
  token: string;
  tokenPrefix: string;
  auth: AuthContext;
  label?: string;
  createdAt: string;
}

interface TokensFile {
  version: 1;
  tokens: StoredTokenRecord[];
}

function writeFileSecureAtomic(filePath: string, content: string): void {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(4).toString('hex')}`;
  fs.writeFileSync(tmp, content, { encoding: 'utf8', mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, filePath);
  fs.chmodSync(filePath, 0o600);
}

export class AuthStore {
  readonly filePath: string;

  constructor(dataDirOrFile: string) {
    const resolved = path.resolve(dataDirOrFile);
    this.filePath = resolved.endsWith('.json') ? resolved : path.join(resolved, 'tokens.json');
    this.ensureFile();
  }

  private ensureFile(): void {
    if (fs.existsSync(this.filePath)) {
      fs.chmodSync(this.filePath, 0o600);
      return;
    }
    const empty: TokensFile = { version: 1, tokens: [] };
    writeFileSecureAtomic(this.filePath, JSON.stringify(empty, null, 2) + '\n');
  }

  private readAll(): TokensFile {
    this.ensureFile();
    const raw = fs.readFileSync(this.filePath, 'utf8');
    const parsed = JSON.parse(raw) as Partial<TokensFile>;
    const tokens = Array.isArray(parsed.tokens) ? parsed.tokens : [];
    return { version: 1, tokens };
  }

  private writeAll(data: TokensFile): void {
    writeFileSecureAtomic(this.filePath, JSON.stringify(data, null, 2) + '\n');
  }

  issueToken(auth: AuthContext, label?: string): IssuedToken {
    const token = `kms_${randomBytes(24).toString('base64url')}`;
    const tokenHash = sha256Hex(token);
    const tokenPrefix = token.slice(0, 10);
    const id = `tok_${randomUUID()}`;
    const createdAt = new Date().toISOString();
    const cleanAuth: AuthContext = {
      ownerId: auth.ownerId,
      role: auth.role,
      ...(auth.sourceId ? { sourceId: auth.sourceId } : {}),
      ...(auth.workId ? { workId: auth.workId } : {}),
      ...(auth.restrictedNoPrivate ? { restrictedNoPrivate: true } : {}),
      ...(auth.grantedEventIds?.length ? { grantedEventIds: [...auth.grantedEventIds] } : {}),
      ...(auth.grantedArtifactIds?.length ? { grantedArtifactIds: [...auth.grantedArtifactIds] } : {}),
    };
    const record: StoredTokenRecord = {
      id,
      tokenHash,
      tokenPrefix,
      auth: cleanAuth,
      ...(label ? { label } : {}),
      createdAt,
    };
    const data = this.readAll();
    data.tokens.push(record);
    this.writeAll(data);
    return { id, token, tokenPrefix, auth: cleanAuth, ...(label ? { label } : {}), createdAt };
  }

  revokeToken(idOrPrefix: string): boolean {
    const data = this.readAll();
    let changed = false;
    const now = new Date().toISOString();
    for (const rec of data.tokens) {
      if ((rec.id === idOrPrefix || rec.tokenPrefix === idOrPrefix) && !rec.revokedAt) {
        rec.revokedAt = now;
        changed = true;
      }
    }
    if (changed) this.writeAll(data);
    return changed;
  }

  listTokens(): StoredTokenSummary[] {
    return this.readAll().tokens.map(({ tokenHash: _ignored, ...summary }) => summary);
  }

  resolveBearer(authorizationHeader: string | undefined): AuthContext | null {
    if (!authorizationHeader || !authorizationHeader.startsWith('Bearer ')) return null;
    const raw = authorizationHeader.slice('Bearer '.length).trim();
    if (!raw) return null;
    const presentedBuf = Buffer.from(sha256Hex(raw), 'hex');
    let matched: AuthContext | null = null;
    for (const rec of this.readAll().tokens) {
      if (rec.revokedAt || typeof rec.tokenHash !== 'string' || rec.tokenHash.length !== 64) continue;
      const storedBuf = Buffer.from(rec.tokenHash, 'hex');
      if (storedBuf.length === presentedBuf.length && timingSafeEqual(storedBuf, presentedBuf)) {
        matched = rec.auth;
      }
    }
    return matched;
  }
}
