// Every query goes through Scoped, which always binds the signed-in distributor,
// so one distributor can never read or change another's data by mistake.
import type { Member } from "./env";

export class Scoped {
  constructor(private db: D1Database, public readonly distributorId: string) {}

  static for(db: D1Database, member: Member): Scoped {
    return new Scoped(db, member.distributorId);
  }

  /** SQL must use ?1 for distributor_id; other params start at ?2. */
  prepare(sql: string, ...params: unknown[]): D1PreparedStatement {
    if (!/\?1\b/.test(sql)) throw new Error("Scoped query must filter on distributor_id = ?1");
    return this.db.prepare(sql).bind(this.distributorId, ...params);
  }

  all<T>(sql: string, ...params: unknown[]) {
    return this.prepare(sql, ...params).all<T>().then((r) => r.results);
  }
  first<T>(sql: string, ...params: unknown[]) {
    return this.prepare(sql, ...params).first<T>();
  }
  run(sql: string, ...params: unknown[]) {
    return this.prepare(sql, ...params).run();
  }
  /** Runs several scoped statements together: all of them save, or none do. */
  batch(statements: D1PreparedStatement[]) {
    return this.db.batch(statements);
  }
}

export const newId = () => crypto.randomUUID();
