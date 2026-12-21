import { DatabaseSync } from 'node:sqlite';
import type { SqlLike } from '../../relay/src/hub.ts';

/** Mimic Durable Object `ctx.storage.sql.exec(query, ...bindings).toArray()` on node:sqlite. */
export function memSql(init?: string): SqlLike {
  const db = new DatabaseSync(':memory:');
  if (init) db.exec(init);
  return {
    exec(q: string, ...b: unknown[]) {
      const stmt = db.prepare(q);
      const isRead = /^\s*select/i.test(q);
      const rows = isRead ? (stmt.all(...(b as never[])) as Record<string, unknown>[]) : (stmt.run(...(b as never[])), []);
      return { toArray: () => rows };
    },
  };
}
