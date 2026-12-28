/**
 * @fileoverview Atomic persistent storage for Allegro Lokalnie session cookies and CSRF tokens.
 *
 * Persists credentials to `~/.allegro-lokalnie/auth.json` (or `process.env.LOKALNIE_AUTH_PATH`)
 * with restrictive `0o700` directory and `0o600` file permissions, serialized via a FIFO async lock.
 */

import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { DEFAULT_DOMAIN, type LokalnieDomain } from '../config/domains.js';
import { logger } from '../utils/logger.js';

/** Default Allegro Lokalnie `_ui_key` Plug cookie lifetime (30 days in ms). */
export const DEFAULT_SESSION_TTL_MS = 30 * 24 * 60 * 60 * 1000;

const TRACKED_SESSION_COOKIE_NAMES = ['_ui_key', '_cmuid', 'wdctx'] as const;

export interface AutoRefreshState {
  cooldownUntil?: number;
  lastAttemptAt?: number;
  lastSuccessAt?: number;
  lastError?: string;
  requiresManualIntervention?: boolean;
}

export interface StoredSession {
  domain: LokalnieDomain;
  cookies: Record<string, string>;
  csrfToken?: string;
  userId?: string;
  allegroId?: number;
  userAgent?: string;
  obtainedAt: number;
  verifiedAt?: number;
  expiresAt: number;
}

export interface AuthStoreData {
  version: 1;
  activeDomain?: LokalnieDomain;
  sessions: Partial<Record<LokalnieDomain, StoredSession>>;
  autoRefresh?: Partial<Record<LokalnieDomain, AutoRefreshState>>;
}

export interface UpdateSessionCookiesOptions {
  ttlMs?: number;
  allowUiKeyRotation?: boolean;
  expectedUserId?: string;
  csrfToken?: string;
}

/**
 * Manages atomic reading, writing, and clearing of Allegro Lokalnie session data on disk.
 */
export class AuthStorage {
  private readonly filePath: string;
  private mutationLock: Promise<unknown> = Promise.resolve();
  private pendingCorruptBackup = false;

  constructor(customFilePath?: string) {
    this.filePath =
      customFilePath ??
      process.env.LOKALNIE_AUTH_PATH ??
      path.join(os.homedir(), '.allegro-lokalnie', 'auth.json');
  }

  public getFilePath(): string {
    return this.filePath;
  }

  /**
   * Returns the auth file modification timestamp in ms, or `undefined` when missing.
   */
  public async getFileMtimeMs(): Promise<number | undefined> {
    try {
      const stat = await fs.stat(this.filePath);
      return stat.mtimeMs;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        return undefined;
      }
      throw error;
    }
  }

  public async load(): Promise<AuthStoreData> {
    try {
      const raw = await fs.readFile(this.filePath, 'utf-8');
      const trimmed = raw.trim();
      if (!trimmed) {
        this.pendingCorruptBackup = false;
        return { version: 1, sessions: {} };
      }

      const parsedUnknown: unknown = JSON.parse(trimmed);
      if (!parsedUnknown || typeof parsedUnknown !== 'object' || Array.isArray(parsedUnknown)) {
        this.pendingCorruptBackup = false;
        return { version: 1, sessions: {} };
      }
      this.pendingCorruptBackup = false;
      const parsed = parsedUnknown as Partial<AuthStoreData>;
      const store: AuthStoreData = {
        version: 1,
        activeDomain: parsed.activeDomain ?? DEFAULT_DOMAIN,
        sessions:
          parsed.sessions && typeof parsed.sessions === 'object' ? { ...parsed.sessions } : {},
      };
      if (
        parsed.autoRefresh &&
        typeof parsed.autoRefresh === 'object' &&
        !Array.isArray(parsed.autoRefresh)
      ) {
        store.autoRefresh = { ...parsed.autoRefresh };
      }
      return store;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        this.pendingCorruptBackup = false;
        return { version: 1, sessions: {} };
      }
      if (error instanceof SyntaxError) {
        logger.warn('Failed to parse auth storage JSON; backing up before next write', {
          path: this.filePath,
        });
        this.pendingCorruptBackup = true;
        return { version: 1, sessions: {} };
      }
      throw error;
    }
  }

  public async save(data: AuthStoreData): Promise<void> {
    const dir = path.dirname(this.filePath);
    await fs.mkdir(dir, { recursive: true, mode: 0o700 });
    await fs.chmod(dir, 0o700).catch(() => undefined);

    if (this.pendingCorruptBackup) {
      const backupPath = `${this.filePath}.corrupt.${Date.now()}`;
      try {
        const rawBytes = await fs.readFile(this.filePath);
        await fs.writeFile(backupPath, rawBytes, { mode: 0o600 });
        await fs.chmod(backupPath, 0o600).catch(() => undefined);
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
          logger.warn('Failed to back up corrupt auth storage JSON', {
            path: this.filePath,
            backupPath,
            code: (error as NodeJS.ErrnoException).code,
          });
        }
      } finally {
        this.pendingCorruptBackup = false;
      }
    }

    const payload: AuthStoreData = {
      version: 1,
      activeDomain: data.activeDomain ?? DEFAULT_DOMAIN,
      sessions: data.sessions ?? {},
      ...(data.autoRefresh && Object.keys(data.autoRefresh).length > 0
        ? { autoRefresh: data.autoRefresh }
        : {}),
    };

    const serialized = JSON.stringify(payload, null, 2);
    const randomSuffix = crypto.randomBytes(6).toString('hex');
    const tempPath = `${this.filePath}.${process.pid}.${Date.now()}.${randomSuffix}.tmp`;

    await fs.writeFile(tempPath, serialized, {
      encoding: 'utf-8',
      mode: 0o600,
    });

    try {
      await fs.rename(tempPath, this.filePath);
    } catch {
      await fs.writeFile(this.filePath, serialized, {
        encoding: 'utf-8',
        mode: 0o600,
      });
      await fs.chmod(this.filePath, 0o600).catch(() => undefined);
      await fs.unlink(tempPath).catch(() => undefined);
    }
  }

  public async getSession(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<StoredSession | undefined> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return store.sessions[domain];
    });
  }

  public async saveSession(session: StoredSession): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      store.activeDomain = session.domain;
      store.sessions[session.domain] = session;
      await this.save(store);
    });
  }

  public async clearDomain(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<boolean> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      const hadData = Boolean(store.sessions[domain]);
      delete store.sessions[domain];
      if (store.autoRefresh) {
        delete store.autoRefresh[domain];
      }
      await this.save(store);
      return hadData;
    });
  }

  public async clearAll(): Promise<void> {
    return this.withMutationLock(async () => {
      await this.save({ version: 1, sessions: {} });
    });
  }

  /**
   * Reads persisted auto-refresh state for `domain`.
   */
  public async getAutoRefreshState(
    domain: LokalnieDomain = DEFAULT_DOMAIN
  ): Promise<AutoRefreshState | undefined> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      return store.autoRefresh?.[domain];
    });
  }

  /**
   * Persists auto-refresh state for `domain` atomically.
   */
  public async saveAutoRefreshState(
    domain: LokalnieDomain,
    state: AutoRefreshState
  ): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      store.autoRefresh = {
        ...(store.autoRefresh ?? {}),
        [domain]: { ...state },
      };
      await this.save(store);
    });
  }

  /**
   * Removes persisted auto-refresh state for `domain`.
   */
  public async clearAutoRefreshState(domain: LokalnieDomain = DEFAULT_DOMAIN): Promise<void> {
    return this.withMutationLock(async () => {
      const store = await this.load();
      if (!store.autoRefresh?.[domain]) {
        return;
      }
      delete store.autoRefresh[domain];
      await this.save(store);
    });
  }

  /**
   * Updates tracked session cookies on an existing authenticated session without persisting anonymous cookies.
   */
  public async updateSessionCookies(
    domain: LokalnieDomain,
    updatedCookies: Record<string, string>,
    ttlOrOptions: number | UpdateSessionCookiesOptions = DEFAULT_SESSION_TTL_MS,
    csrfTokenArg?: string
  ): Promise<{ updated: boolean; uiKeyRotated: boolean }> {
    const options: UpdateSessionCookiesOptions =
      typeof ttlOrOptions === 'number' ? { ttlMs: ttlOrOptions } : ttlOrOptions;
    const ttlMs = options.ttlMs ?? DEFAULT_SESSION_TTL_MS;
    const allowUiKeyRotation = options.allowUiKeyRotation ?? true;
    const expectedUserId = options.expectedUserId;
    const nextCsrf = (options.csrfToken ?? csrfTokenArg)?.trim() || undefined;

    return this.withMutationLock(async () => {
      const store = await this.load();
      const existing = store.sessions[domain];
      if (!existing || !existing.userId || !existing.cookies?._ui_key) {
        return { updated: false, uiKeyRotated: false };
      }
      if (expectedUserId !== undefined && existing.userId !== expectedUserId) {
        return { updated: false, uiKeyRotated: false };
      }

      const filteredChangedCookies: Record<string, string> = {};
      for (const name of TRACKED_SESSION_COOKIE_NAMES) {
        if (name === '_ui_key' && !allowUiKeyRotation) {
          continue;
        }
        const rawValue = updatedCookies[name];
        if (typeof rawValue === 'string') {
          const trimmed = rawValue.trim();
          if (trimmed && trimmed !== existing.cookies[name]) {
            filteredChangedCookies[name] = trimmed;
          }
        }
      }

      const csrfChanged = Boolean(nextCsrf && nextCsrf !== existing.csrfToken);

      if (Object.keys(filteredChangedCookies).length === 0 && !csrfChanged) {
        return { updated: false, uiKeyRotated: false };
      }

      const uiKeyRotated = Boolean(filteredChangedCookies._ui_key);
      const now = Date.now();
      store.sessions[domain] = {
        ...existing,
        cookies: {
          ...existing.cookies,
          ...filteredChangedCookies,
        },
        ...(csrfChanged ? { csrfToken: nextCsrf } : {}),
        verifiedAt: now,
        expiresAt: uiKeyRotated ? now + ttlMs : existing.expiresAt,
      };
      await this.save(store);
      return { updated: true, uiKeyRotated };
    });
  }

  private withMutationLock<T>(operation: () => Promise<T>): Promise<T> {
    const next = this.mutationLock.then(operation, operation);
    this.mutationLock = next.then(
      () => undefined,
      () => undefined
    );
    return next;
  }
}
