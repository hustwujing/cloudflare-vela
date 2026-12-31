import type { PasswordVerifier } from "../auth/password";

export interface Identity {
  userId: string;
  username: string;
}

export class AuthRepository {
  constructor(private readonly db: D1Database) {}

  async createUser(username: string, verifier: PasswordVerifier): Promise<Identity | null> {
    const { version, iterations, salt, hash } = verifier;
    return this.db.prepare(`
      INSERT INTO users (user_id, username, normalized_name, version, iterations, salt, hash)
      VALUES (?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(normalized_name) DO NOTHING
      RETURNING user_id AS userId, username
    `).bind(crypto.randomUUID(), username, username.toLowerCase(), version, iterations, salt, hash)
      .first<Identity>();
  }

  findUserByNormalizedName(name: string) {
    return this.db.prepare(`
      SELECT user_id AS userId, username, version, iterations, salt, hash
      FROM users WHERE normalized_name = ?
    `).bind(name).first<Identity & PasswordVerifier>();
  }

  async createSession(tokenHash: string, userId: string, now: number, expiresAt: number) {
    await this.db.prepare(`
      INSERT INTO login_sessions (token_hash, user_id, renewed_at, expires_at)
      VALUES (?, ?, ?, ?)
    `).bind(tokenHash, userId, now, expiresAt).run();
  }

  resolveSession(tokenHash: string, now: number) {
    return this.db.prepare(`
      SELECT u.user_id AS userId, u.username, s.renewed_at AS renewedAt, s.expires_at AS expiresAt
      FROM login_sessions s JOIN users u ON s.user_id = u.user_id
      WHERE s.token_hash = ? AND s.expires_at > ?
    `).bind(tokenHash, now).first<Identity & { renewedAt: number; expiresAt: number }>();
  }

  async renewSession(tokenHash: string, renewedAt: number, now: number, expiresAt: number) {
    const result = await this.db.prepare(`
      UPDATE login_sessions SET renewed_at = ?, expires_at = ?
      WHERE token_hash = ? AND renewed_at = ? AND expires_at > ?
    `).bind(now, expiresAt, tokenHash, renewedAt, now).run();
    return result.meta.changes === 1;
  }

  async revokeSession(tokenHash: string) {
    await this.db.prepare("DELETE FROM login_sessions WHERE token_hash = ?").bind(tokenHash).run();
  }

  async cleanupExpiredSessions(now: number) {
    await this.db.prepare("DELETE FROM login_sessions WHERE expires_at <= ?").bind(now).run();
  }
}
