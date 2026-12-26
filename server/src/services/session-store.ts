/**
 * The PostgreSQL session store. A session loaded from the database is only
 * ever updated there, never inserted: a request still running when its session
 * is deleted (sign-out, password change or reset, disabled account) would
 * otherwise write the row back and keep the session alive.
 */

import type { SessionData } from 'express-session';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import type pg from 'pg';

type LoadedSession = SessionData & { fromStore?: true };

const PgSession = connectPgSimple(session);

export class SessionStore extends PgSession {
  constructor(private readonly sessionPool: pg.Pool) {
    super({
      pool: sessionPool,
      tableName: 'session',
      createTableIfMissing: false, // We create it in schema.ts
      pruneSessionInterval: 60 * 15, // Prune expired sessions every 15 minutes
    });
  }

  override get(sid: string, callback: (err: unknown, session?: SessionData | null) => void): void {
    super.get(sid, (error, data) => {
      if (data) (data as LoadedSession).fromStore = true;
      callback(error, data);
    });
  }

  override set(sid: string, data: SessionData, callback?: (err?: unknown) => void): void {
    const { fromStore, ...stored } = data as LoadedSession;
    if (!fromStore) {
      super.set(sid, data, callback);
      return;
    }
    const expires = data.cookie.expires ? new Date(data.cookie.expires).getTime() : Date.now() + 24 * 60 * 60 * 1000;
    this.sessionPool.query('UPDATE session SET sess = $1, expire = to_timestamp($2) WHERE sid = $3', [stored, Math.ceil(expires / 1000), sid])
      .then(() => callback?.(), (error: unknown) => callback?.(error));
  }
}
